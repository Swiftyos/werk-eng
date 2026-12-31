"""Geometric DFM, tolerance stack-up, and tool-accessibility (DFA) adapter.

Combines:
1. Exact OpenCASCADE (OCP / CadQuery) B-Rep solid interference, minimum clearance
   (BRepExtrema_DistShapeShape), wall-thickness / hole-to-edge / boss-to-wall checks,
   and overhang-angle inspection.
2. Native Python + Pint dimensional tolerance stack-up (worst-case, RSS, deterministic
   Monte Carlo), ISO 286 hole/shaft fit classification, FDM shrinkage compensation,
   and heat-set insert boss sizing driven by workshop.yaml (via tolerance_stack.py).
3. Tool keep-out envelope accessibility (hex driver, soldering iron, wrench swing,
   connector pull) and linear insertion-path collision checks in assembly sequence order.
"""

from __future__ import annotations

import importlib.util
import json
import math
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol, cast

from ..models import Artifact, Quantity, RequirementResult, Transform
from ..spine import requirement_rows
from ..units import as_quantity
from ..verification import evaluate_requirement, summarize_status
from ..workshop import WorkshopProfile, validate_workshop
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionRuntime,
    adapter_config,
    make_artifact,
    native_only_availability,
    resolve_backend,
    safe_project_path,
)
from .tolerance_stack import (
    evaluate_fdm_shrinkage,
    evaluate_heat_set_boss,
    evaluate_iso286_fit,
    evaluate_tolerance_stack,
    workshop_min_wall_mm,
    workshop_process_tolerance_mm,
)


class _CollisionManager(Protocol):
    def add_object(self, name: str, mesh: Any) -> None: ...

    def in_collision_single(self, mesh: Any) -> bool: ...

    def min_distance_single(self, mesh: Any) -> float: ...


class _DistanceValues(Protocol):
    def min(self) -> float: ...


def _ocp_available() -> bool:
    return (
        importlib.util.find_spec("OCP") is not None
        and importlib.util.find_spec("cadquery") is not None
    )


def _load_workshop(
    context: AdapterContext, config: dict[str, Any]
) -> tuple[WorkshopProfile | None, str | None]:
    if context.workshop is not None:
        return context.workshop, context.workshop_sha256
    raw_path = context.parameters.get("workshop_path") or config.get("workshop_path")
    if not raw_path:
        return None, None
    path = Path(str(raw_path)).expanduser().resolve()
    workshop, report = validate_workshop(path)
    if workshop is None or not report.valid:
        raise AdapterError(f"Invalid workshop profile: {raw_path}")
    return workshop, report.workshop_sha256


def _workshop_max_overhang_deg(workshop: WorkshopProfile | None) -> float:
    if workshop is not None:
        for fab in workshop.fabrication:
            if fab.process == "fdm" and fab.max_overhang_angle is not None:
                return float(as_quantity(fab.max_overhang_angle).to("deg").magnitude)
    return 55.0


def _build_primitive_shape(spec: dict[str, Any]) -> Any:
    import cadquery as cq

    kind = str(spec.get("primitive", "box")).lower()
    center_x, center_y, center_z = [
        float(v) for v in spec.get("center", [0.0, 0.0, 0.0])
    ]
    center = (center_x, center_y, center_z)
    if kind == "box":
        sx, sy, sz = [float(v) for v in spec.get("size", [10.0, 10.0, 10.0])]
        wp = cq.Workplane("XY").box(sx, sy, sz).translate(center)
    elif kind == "cylinder":
        radius = float(spec.get("radius", 5.0))
        height = float(spec.get("height", 10.0))
        wp = cq.Workplane("XY").cylinder(height, radius).translate(center)
    else:
        raise AdapterError(f"Unsupported geometric_dfm primitive {kind!r}")
    value = wp.val()
    if not isinstance(value, cq.Shape):
        raise AdapterError("Geometric DFM primitive did not produce a CAD shape")
    return value.wrapped


def _load_step_shape(path: Path) -> Any:
    import cadquery as cq

    value = cq.importers.importStep(str(path)).val()
    if not isinstance(value, cq.Shape):
        raise AdapterError(f"STEP input did not produce a CAD shape: {path}")
    return value.wrapped


def _shape_volume_mm3(shape: Any) -> float:
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props)
    return max(0.0, float(props.Mass()))


def _shape_bbox_mm(shape: Any) -> tuple[float, float, float, float, float, float]:
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib

    box = Bnd_Box()
    BRepBndLib.Add_s(shape, box)
    v0, v1, v2, v3, v4, v5 = (float(v) for v in box.Get())
    return v0, v1, v2, v3, v4, v5


def _boolean_intersection_volume_mm3(shape_a: Any, shape_b: Any) -> float:
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Common

    common = BRepAlgoAPI_Common(shape_a, shape_b)
    common.Build()
    if not common.IsDone():
        raise AdapterError(
            "OCP boolean intersection failed; interference is inconclusive"
        )
    return _shape_volume_mm3(common.Shape())


def _min_distance_mm(shape_a: Any, shape_b: Any) -> float:
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape

    dist = BRepExtrema_DistShapeShape(shape_a, shape_b)
    dist.Perform()
    if not dist.IsDone():
        raise AdapterError("OCP distance calculation failed; clearance is inconclusive")
    return max(0.0, float(dist.Value()))


def _inspect_overhangs(
    shape: Any, build_dir: tuple[float, float, float], max_overhang_deg: float
) -> dict[str, Any]:
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepGProp import BRepGProp, BRepGProp_Face
    from OCP.gp import gp_Pnt, gp_Vec
    from OCP.GProp import GProp_GProps
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    bx, by, bz = build_dir
    bnorm = math.sqrt(bx * bx + by * by + bz * bz) or 1.0
    bx, by, bz = bx / bnorm, by / bnorm, bz / bnorm

    bbox = _shape_bbox_mm(shape)
    z_min = bbox[2]
    overhang_area_mm2 = 0.0
    max_angle_deg = 0.0
    overhang_faces = 0

    explorer = TopExp_Explorer(shape, TopAbs_FACE)
    while explorer.More():
        face = TopoDS.Face_s(explorer.Current())
        surf = BRepAdaptor_Surface(face)
        u_mid = 0.5 * (surf.FirstUParameter() + surf.LastUParameter())
        v_mid = 0.5 * (surf.FirstVParameter() + surf.LastVParameter())
        pnt = gp_Pnt()
        vec = gp_Vec()
        BRepGProp_Face(face).Normal(u_mid, v_mid, pnt, vec)
        vlen = vec.Magnitude()
        if vlen > 1e-9:
            nx, ny, nz = vec.X() / vlen, vec.Y() / vlen, vec.Z() / vlen
            dot = nx * bx + ny * by + nz * bz
            if dot < -1e-6 and float(pnt.Z()) > z_min + 0.05:
                overhang_deg = math.degrees(math.asin(min(1.0, abs(dot))))
                if overhang_deg > max_angle_deg:
                    max_angle_deg = overhang_deg
                if overhang_deg > max_overhang_deg:
                    fprops = GProp_GProps()
                    BRepGProp.SurfaceProperties_s(face, fprops)
                    overhang_area_mm2 += max(0.0, float(fprops.Mass()))
                    overhang_faces += 1
        explorer.Next()

    return {
        "overhang_area_mm2": round(overhang_area_mm2, 4),
        "max_overhang_angle_deg": round(max_angle_deg, 2),
        "overhang_face_count": overhang_faces,
    }


def _estimate_min_wall_thickness_mm(shape: Any) -> float:
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepGProp import BRepGProp_Face
    from OCP.gp import gp_Pnt, gp_Vec
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    faces: list[tuple[Any, tuple[float, float, float]]] = []
    explorer = TopExp_Explorer(shape, TopAbs_FACE)
    while explorer.More():
        face = TopoDS.Face_s(explorer.Current())
        surf = BRepAdaptor_Surface(face)
        u_mid = 0.5 * (surf.FirstUParameter() + surf.LastUParameter())
        v_mid = 0.5 * (surf.FirstVParameter() + surf.LastVParameter())
        pnt = gp_Pnt()
        vec = gp_Vec()
        BRepGProp_Face(face).Normal(u_mid, v_mid, pnt, vec)
        vlen = vec.Magnitude()
        if vlen > 1e-9:
            faces.append((face, (vec.X() / vlen, vec.Y() / vlen, vec.Z() / vlen)))
        explorer.Next()

    min_wall = float("inf")
    for i in range(len(faces)):
        fa, na = faces[i]
        for j in range(i + 1, len(faces)):
            fb, nb = faces[j]
            dot = na[0] * nb[0] + na[1] * nb[1] + na[2] * nb[2]
            if dot < -0.95:
                d = _min_distance_mm(fa, fb)
                if 1e-4 < d < min_wall:
                    min_wall = d
    if math.isinf(min_wall):
        bbox = _shape_bbox_mm(shape)
        min_wall = min(bbox[3] - bbox[0], bbox[4] - bbox[1], bbox[5] - bbox[2])
    return round(max(0.0, min_wall), 4)


def _orient_shape_along_axis(
    shape: Any, origin: tuple[float, float, float], axis: tuple[float, float, float]
) -> Any:
    """Transform a +Z-aligned OCP shape so its origin sits at origin and +Z aligns with axis."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.gp import gp_Ax3, gp_Dir, gp_Pnt, gp_Trsf

    ax, ay, az = axis
    norm = math.sqrt(ax * ax + ay * ay + az * az) or 1.0
    target = gp_Ax3(gp_Pnt(*origin), gp_Dir(ax / norm, ay / norm, az / norm))
    trsf = gp_Trsf()
    trsf.SetTransformation(target, gp_Ax3())
    return BRepBuilderAPI_Transform(shape, trsf, True).Shape()


def _make_tool_envelope_shape(tool_spec: dict[str, Any]) -> Any:
    """Build an OpenCASCADE keep-out solid for a workshop tool along its access axis."""
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeCone, BRepPrimAPI_MakeCylinder
    from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt

    kind = str(tool_spec.get("tool", "hex_driver")).lower()
    origin_x, origin_y, origin_z = [
        float(v) for v in tool_spec.get("origin", [0.0, 0.0, 0.0])
    ]
    axis_x, axis_y, axis_z = [float(v) for v in tool_spec.get("axis", [0.0, 0.0, 1.0])]
    origin = (origin_x, origin_y, origin_z)
    axis = (axis_x, axis_y, axis_z)
    start_offset = float(tool_spec.get("start_offset_mm", 0.5))

    if kind == "hex_driver":
        shaft_d = float(tool_spec.get("shaft_diameter_mm", 6.0))
        shaft_len = float(tool_spec.get("shaft_length_mm", 60.0))
        handle_d = float(tool_spec.get("handle_diameter_mm", 22.0))
        handle_len = float(tool_spec.get("handle_length_mm", 80.0))
        s1 = BRepPrimAPI_MakeCylinder(
            gp_Ax2(gp_Pnt(0, 0, start_offset), gp_Dir(0, 0, 1)),
            shaft_d / 2.0,
            shaft_len,
        ).Shape()
        s2 = BRepPrimAPI_MakeCylinder(
            gp_Ax2(gp_Pnt(0, 0, start_offset + shaft_len), gp_Dir(0, 0, 1)),
            handle_d / 2.0,
            handle_len,
        ).Shape()
        local = BRepAlgoAPI_Fuse(s1, s2).Shape()
    elif kind == "soldering_iron":
        tip_d = float(tool_spec.get("tip_diameter_mm", 3.0))
        barrel_d = float(tool_spec.get("barrel_diameter_mm", 14.0))
        reach = float(tool_spec.get("reach_mm", 75.0))
        local = BRepPrimAPI_MakeCone(
            gp_Ax2(gp_Pnt(0, 0, start_offset), gp_Dir(0, 0, 1)),
            tip_d / 2.0,
            barrel_d / 2.0,
            reach,
        ).Shape()
    elif kind == "wrench_swing":
        swing_r = float(tool_spec.get("swing_radius_mm", 35.0))
        thickness = float(tool_spec.get("wrench_thickness_mm", 8.0))
        local = BRepPrimAPI_MakeCylinder(
            gp_Ax2(gp_Pnt(0, 0, start_offset), gp_Dir(0, 0, 1)), swing_r, thickness
        ).Shape()
    elif kind == "connector_pull":
        pull_d = float(tool_spec.get("envelope_diameter_mm", 16.0))
        pull_len = float(tool_spec.get("pull_clearance_mm", 25.0))
        local = BRepPrimAPI_MakeCylinder(
            gp_Ax2(gp_Pnt(0, 0, start_offset), gp_Dir(0, 0, 1)), pull_d / 2.0, pull_len
        ).Shape()
    else:
        raise AdapterError(f"Unsupported tool envelope kind {kind!r}")

    return _orient_shape_along_axis(local, origin, axis)


def _translate_shape(shape: Any, dx: float, dy: float, dz: float) -> Any:
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.gp import gp_Trsf, gp_Vec

    trsf = gp_Trsf()
    trsf.SetTranslation(gp_Vec(dx, dy, dz))
    return BRepBuilderAPI_Transform(shape, trsf, True).Shape()


def _translation_mm(transform: Transform) -> tuple[float, float, float]:
    if transform.translation is None:
        return 0.0, 0.0, 0.0
    values = [
        float(as_quantity(component).to("mm").magnitude)
        for component in (
            transform.translation.x,
            transform.translation.y,
            transform.translation.z,
        )
    ]
    return values[0], values[1], values[2]


def _rotation_rad(transform: Transform) -> tuple[float, tuple[float, float, float]]:
    if transform.rotation is None:
        return 0.0, (0.0, 0.0, 1.0)
    angle = math.radians(
        float(as_quantity(transform.rotation.angle).to("deg").magnitude)
    )
    raw_axis = (
        transform.rotation.axis.x,
        transform.rotation.axis.y,
        transform.rotation.axis.z,
    )
    length = math.sqrt(sum(component * component for component in raw_axis))
    if length == 0:
        if abs(angle) > 1e-12:
            raise AdapterError("A nonzero DFM part rotation needs a nonzero axis")
        return 0.0, (0.0, 0.0, 1.0)
    return angle, (
        raw_axis[0] / length,
        raw_axis[1] / length,
        raw_axis[2] / length,
    )


def _apply_transform_to_shape(shape: Any, transform: Transform) -> Any:
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf

    if float(transform.scale) != 1.0:
        scale = gp_Trsf()
        scale.SetScale(gp_Pnt(0, 0, 0), float(transform.scale))
        shape = BRepBuilderAPI_Transform(shape, scale, True).Shape()
    angle, axis = _rotation_rad(transform)
    if abs(angle) > 1e-12:
        rotation = gp_Trsf()
        rotation.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(*axis)), angle)
        shape = BRepBuilderAPI_Transform(shape, rotation, True).Shape()
    translation = _translation_mm(transform)
    if any(abs(component) > 1e-12 for component in translation):
        shape = _translate_shape(shape, *translation)
    return shape


def _apply_transform_to_mesh(mesh: Any, transform: Transform) -> Any:
    import trimesh

    result = mesh.copy()
    if float(transform.scale) != 1.0:
        result.apply_scale(float(transform.scale))
    angle, axis = _rotation_rad(transform)
    if abs(angle) > 1e-12:
        rotation_matrix = cast(
            Callable[[float, tuple[float, float, float]], object],
            trimesh.transformations.rotation_matrix,
        )
        result.apply_transform(rotation_matrix(angle, axis))
    translation = _translation_mm(transform)
    if any(abs(component) > 1e-12 for component in translation):
        result.apply_translation(translation)
    return result


def _transform_is_identity(transform: Transform) -> bool:
    angle, _axis = _rotation_rad(transform)
    return (
        float(transform.scale) == 1.0
        and abs(angle) <= 1e-12
        and all(abs(component) <= 1e-12 for component in _translation_mm(transform))
    )


def _spine_transforms(spine: Any) -> dict[str, list[Transform]]:
    """Return leaf-to-root placement transforms; the root transform is not applied."""
    placements: dict[str, list[Transform]] = {}

    def visit(node: Any, inherited: list[Transform], *, root: bool = False) -> None:
        transforms = inherited if root else [node.transform, *inherited]
        placements[node.id] = transforms
        for child in node.children:
            visit(child, transforms)

    visit(spine.root, [], root=True)
    return placements


def _ocp_shape_to_trimesh(shape: Any, deflection: float = 0.05) -> Any:
    """Tessellate an OCP TopoDS_Shape into a trimesh.Trimesh."""
    import cadquery as cq
    import numpy as np
    import trimesh

    verts, tris = cq.Shape(shape).tessellate(deflection)
    v_arr = np.array(
        [[float(p.x), float(p.y), float(p.z)] for p in verts], dtype=np.float64
    )
    f_arr = np.array(tris, dtype=np.int64)
    return trimesh.Trimesh(vertices=v_arr, faces=f_arr, process=True)


def _build_primitive_trimesh(spec: dict[str, Any]) -> Any:
    import trimesh

    kind = str(spec.get("primitive", "box")).lower()
    center = [float(v) for v in spec.get("center", [0.0, 0.0, 0.0])]
    if kind == "box":
        sx, sy, sz = [float(v) for v in spec.get("size", [10.0, 10.0, 10.0])]
        mesh = trimesh.creation.box(extents=[sx, sy, sz])
    elif kind == "cylinder":
        radius = float(spec.get("radius", 5.0))
        height = float(spec.get("height", 10.0))
        mesh = trimesh.creation.cylinder(radius=radius, height=height, sections=32)
    else:
        raise AdapterError(f"Unsupported geometric_dfm primitive {kind!r}")
    mesh.apply_translation(center)
    return mesh


def _load_mesh_file(path: Path) -> Any:
    import trimesh

    mesh = trimesh.load(str(path), force="mesh")
    if not isinstance(mesh, trimesh.Trimesh):
        raise AdapterError(f"Failed to load triangle mesh from {path}")
    return mesh


def _trimesh_pair_check(mesh_a: Any, mesh_b: Any) -> tuple[bool, float, float]:
    """Check collision & min distance using trimesh.

    Returns (collides, penetration_mm, clearance_mm).
    """
    import trimesh

    if importlib.util.find_spec("fcl") is not None:
        manager_factory = cast(
            Callable[[], _CollisionManager], trimesh.collision.CollisionManager
        )
        cm = manager_factory()
        cm.add_object("a", mesh_a)
        collides = bool(cm.in_collision_single(mesh_b))
        raw_dist = float(cm.min_distance_single(mesh_b))
        if collides:
            return True, max(0.0, -raw_dist), 0.0
        return False, 0.0, max(0.0, raw_dist)

    # Pure-trimesh fallback when python-fcl is not installed
    a_min, a_max = mesh_a.bounds
    b_min, b_max = mesh_b.bounds
    aabb_overlap = bool((a_min <= b_max).all() and (b_min <= a_max).all())
    collides = False
    if aabb_overlap:
        try:
            if mesh_a.is_watertight and bool(mesh_a.contains(mesh_b.vertices).any()):
                collides = True
            elif mesh_b.is_watertight and bool(mesh_b.contains(mesh_a.vertices).any()):
                collides = True
        except Exception as exc:
            raise AdapterError(f"Pure-trimesh containment check failed: {exc}") from exc
        if not collides:
            raise AdapterError(
                "Pure-trimesh collision is inconclusive for overlapping bounds without contained vertices; "
                "install python-fcl or use the exact OCP engine"
            )
    if collides:
        return True, 0.0, 0.0
    try:
        closest_point = cast(
            Callable[[Any, Any], tuple[object, _DistanceValues, object]],
            trimesh.proximity.closest_point_naive,
        )
        _, d_ab, _ = closest_point(mesh_a, mesh_b.vertices)
        _, d_ba, _ = closest_point(mesh_b, mesh_a.vertices)
        clearance = max(0.0, float(min(d_ab.min(), d_ba.min())))
    except Exception as exc:
        raise AdapterError(f"Pure-trimesh distance calculation failed: {exc}") from exc
    return False, 0.0, clearance


def _fcl_build_object(
    mesh: Any, translation: tuple[float, float, float] | None = None
) -> Any:
    import fcl
    import numpy as np

    verts = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces, dtype=np.int64)
    bvh = fcl.BVHModel()
    bvh.beginModel(len(faces), len(verts))
    bvh.addSubModel(verts, faces)
    bvh.endModel()
    if translation is not None:
        tf = fcl.Transform(np.asarray(translation, dtype=np.float64))
        return fcl.CollisionObject(bvh, tf)
    return fcl.CollisionObject(bvh)


def _fcl_pair_check(obj_a: Any, obj_b: Any) -> tuple[bool, float, float]:
    """Check collision & min distance directly via python-fcl.

    Returns (collides, penetration_mm, clearance_mm).
    """
    import fcl

    cres = fcl.CollisionResult()
    fcl.collide(
        obj_a,
        obj_b,
        fcl.CollisionRequest(enable_contact=True, num_max_contacts=16),
        cres,
    )
    if cres.is_collision:
        pen = max((abs(float(c.penetration_depth)) for c in cres.contacts), default=0.0)
        return True, pen, 0.0
    dres = fcl.DistanceResult()
    dist = float(fcl.distance(obj_a, obj_b, fcl.DistanceRequest(), dres))
    return False, 0.0, max(0.0, dist)


class GeometricDfmAdapter:
    """B-Rep interference/clearance, tolerance stack-up, and tool-accessibility adapter."""

    name = "geometric_dfm"
    version = "0.2.0"
    domain = "manufacturing"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        has_ocp = _ocp_available()
        return native_only_availability(
            adapter=self.name,
            domain=self.domain,
            binary_or_package="OCP/cadquery + numpy" if has_ocp else "numpy (no OCP)",
            version=self.version,
            install_hint="Built into eng-core (CadQuery/OCP enabled for B-Rep checks).",
            backend=backend,
        )

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        if backend == "docker":
            availability = self.probe_availability(backend="docker")
            raise AdapterError(
                availability.unavailable_reason
                or "Adapter 'geometric_dfm' is native-only and has no verified Docker image; use backend='native' or backend='auto'."
            )
        workshop, workshop_sha256 = _load_workshop(context, config)

        default_tol_mm = workshop_process_tolerance_mm(workshop, config.get("process"))
        default_wall_mm = workshop_min_wall_mm(workshop, config.get("process"))
        default_overhang_deg = _workshop_max_overhang_deg(workshop)

        min_clearance_req_mm = float(
            as_quantity(
                config.get("min_clearance", {"value": default_tol_mm, "unit": "mm"})
            )
            .to("mm")
            .magnitude
        )
        min_wall_req_mm = float(
            as_quantity(
                config.get(
                    "min_wall_thickness", {"value": default_wall_mm, "unit": "mm"}
                )
            )
            .to("mm")
            .magnitude
        )
        max_overhang_req_deg = float(
            as_quantity(
                config.get(
                    "max_overhang_angle", {"value": default_overhang_deg, "unit": "deg"}
                )
            )
            .to("deg")
            .magnitude
        )
        build_x, build_y, build_z = [
            float(v) for v in config.get("build_direction", [0.0, 0.0, 1.0])
        ]
        build_dir = (build_x, build_y, build_z)

        findings: list[dict[str, Any]] = []
        inputs: list[Artifact] = []
        shapes: dict[str, Any] = {}

        # 1. Load local part geometry and apply its recursive spine placement.
        part_specs = list(config.get("parts", []))
        part_input_mode = "explicit" if part_specs else "none"
        if not part_specs and context.build is not None:
            part_input_mode = "build"

            def _collect_built(node_build: Any) -> None:
                if node_build.children and node_build.geometry is not None:
                    raise AdapterError(
                        f"Built source assembly {node_build.node.id!r} has own geometry that cannot be isolated "
                        "from its assembled STEP; provide an explicit local part STEP"
                    )
                if not node_build.children:
                    if (
                        node_build.step_path is None
                        or not node_build.step_path.is_file()
                    ):
                        raise AdapterError(
                            f"Built part {node_build.node.id!r} has no readable local STEP artifact"
                        )
                    try:
                        rel = (
                            node_build.step_path.resolve()
                            .relative_to(context.project_dir.resolve())
                            .as_posix()
                        )
                    except ValueError:
                        rel = str(node_build.step_path)
                    part_specs.append({"id": node_build.node.id, "step": rel})
                for child in node_build.children:
                    _collect_built(child)

            _collect_built(context.build)
        if not part_specs:
            raise AdapterError(
                "geometric_dfm requires explicit parts or built geometry; no geometry was checked"
            )

        raw_apply_transforms = config.get("apply_spine_transforms", True)
        if not isinstance(raw_apply_transforms, bool):
            raise AdapterError("apply_spine_transforms must be a boolean")
        apply_spine_transforms = raw_apply_transforms
        spine_transforms = (
            _spine_transforms(context.spine) if apply_spine_transforms else {}
        )
        part_placements: list[dict[str, Any]] = []

        optional_deps = {
            "trimesh": importlib.util.find_spec("trimesh") is not None,
            "python_fcl": importlib.util.find_spec("fcl") is not None,
        }
        requested_engine = str(config.get("collision_engine", "ocp")).lower()
        if requested_engine not in ("ocp", "trimesh", "fcl"):
            raise AdapterError(
                f"Unsupported collision_engine {requested_engine!r}; expected 'ocp', 'trimesh', or 'fcl'"
            )

        active_engine = requested_engine
        if requested_engine == "trimesh" and not optional_deps["trimesh"]:
            active_engine = "ocp"
            findings.append(
                {
                    "id": "dependency:optional_collision_engine",
                    "category": "dependency",
                    "severity": "warn",
                    "node_ids": [],
                    "feature_id": None,
                    "margin": None,
                    "message": "Optional collision engine 'trimesh' is not installed; fell back to exact OCP B-Rep.",
                }
            )
        elif requested_engine == "fcl" and not (
            optional_deps["python_fcl"] and optional_deps["trimesh"]
        ):
            active_engine = "ocp"
            findings.append(
                {
                    "id": "dependency:optional_collision_engine",
                    "category": "dependency",
                    "severity": "warn",
                    "node_ids": [],
                    "feature_id": None,
                    "margin": None,
                    "message": "Optional collision engine 'fcl' (requires python-fcl and trimesh) is not installed; fell back to exact OCP B-Rep.",
                }
            )

        meshes: dict[str, Any] = {}
        fcl_objects: dict[str, Any] = {}
        mesh_checks: dict[str, dict[str, Any]] = {}
        mesh_deflection = float(config.get("mesh_deflection_mm", 0.05))

        needs_ocp = active_engine == "ocp" or any(
            bool(s.get("step")) for s in part_specs
        )
        if needs_ocp and not _ocp_available():
            raise AdapterError(
                "OCP/CadQuery is required for B-Rep/STEP geometric_dfm part checks"
            )
        seen_part_ids: set[str] = set()
        for idx, spec in enumerate(part_specs):
            pid = str(spec.get("id", f"part_{idx}"))
            if pid in seen_part_ids:
                raise AdapterError(f"Duplicate geometric_dfm part id {pid!r}")
            seen_part_ids.add(pid)
            matched_spine_node = pid in spine_transforms
            if (
                apply_spine_transforms
                and context.spine.root.children
                and not matched_spine_node
            ):
                raise AdapterError(
                    f"Explicit part {pid!r} has no matching spine node; its assembly placement is unknown. "
                    "Match the node id or set apply_spine_transforms=false for positioned standalone inputs."
                )
            transforms = list(spine_transforms.get(pid, []))
            part_placements.append(
                {
                    "part_id": pid,
                    "source": "spine" if matched_spine_node else "standalone",
                    "transforms": transforms,
                }
            )
            mesh_raw = spec.get("mesh") or spec.get("stl")
            if mesh_raw:
                if active_engine == "ocp":
                    raise AdapterError(
                        f"Mesh/STL part {pid!r} requires collision_engine='trimesh' or 'fcl'"
                    )
                if not optional_deps["trimesh"]:
                    raise AdapterError(
                        "trimesh is required for mesh/STL geometric_dfm part checks"
                    )
                mesh_path = safe_project_path(context.project_dir, str(mesh_raw))
                if not mesh_path.is_file():
                    raise AdapterError(
                        f"Mesh file not found for part {pid!r}: {mesh_raw}"
                    )
                m = _load_mesh_file(mesh_path)
                for transform in transforms:
                    m = _apply_transform_to_mesh(m, transform)
                meshes[pid] = m
                mesh_checks[pid] = {
                    "watertight": bool(m.is_watertight),
                    "faces": int(len(m.faces)),
                }
                inputs.append(
                    make_artifact(
                        mesh_path, context.project_dir, "mesh-input", "model/stl"
                    )
                )
            elif spec.get("step"):
                step_path = safe_project_path(context.project_dir, str(spec["step"]))
                if not step_path.is_file():
                    raise AdapterError(
                        f"STEP file not found for part {pid!r}: {spec['step']}"
                    )
                shp = _load_step_shape(step_path)
                for transform in transforms:
                    shp = _apply_transform_to_shape(shp, transform)
                shapes[pid] = shp
                inputs.append(
                    make_artifact(
                        step_path, context.project_dir, "step-input", "application/step"
                    )
                )
                if active_engine in ("trimesh", "fcl"):
                    m = _ocp_shape_to_trimesh(shp, deflection=mesh_deflection)
                    meshes[pid] = m
                    mesh_checks[pid] = {
                        "watertight": bool(m.is_watertight),
                        "faces": int(len(m.faces)),
                    }
            else:
                if _ocp_available():
                    shp = _build_primitive_shape(spec)
                    for transform in transforms:
                        shp = _apply_transform_to_shape(shp, transform)
                    shapes[pid] = shp
                if active_engine in ("trimesh", "fcl"):
                    m = _build_primitive_trimesh(spec)
                    for transform in transforms:
                        m = _apply_transform_to_mesh(m, transform)
                    meshes[pid] = m
                    mesh_checks[pid] = {
                        "watertight": bool(m.is_watertight),
                        "faces": int(len(m.faces)),
                    }

        if active_engine == "fcl":
            for pid, m in meshes.items():
                fcl_objects[pid] = _fcl_build_object(m)

        # Pairwise interference & clearance
        part_ids = (
            list(meshes.keys())
            if active_engine in ("trimesh", "fcl")
            else list(shapes.keys())
        )
        if not part_ids:
            raise AdapterError(
                "geometric_dfm loaded no compatible part geometry; no interference check was performed"
            )
        interference_pairs: list[dict[str, Any]] = []
        clearance_pairs: list[dict[str, Any]] = []
        max_interference_vol = 0.0
        min_clearance_found: float | None = None

        for i in range(len(part_ids)):
            for j in range(i + 1, len(part_ids)):
                a, b = part_ids[i], part_ids[j]
                if active_engine == "ocp":
                    vol = _boolean_intersection_volume_mm3(shapes[a], shapes[b])
                    if vol > 1e-4:
                        max_interference_vol = max(max_interference_vol, vol)
                        interference_pairs.append(
                            {
                                "part_a": a,
                                "part_b": b,
                                "volume_mm3": round(vol, 4),
                                "engine": "ocp",
                            }
                        )
                        findings.append(
                            {
                                "id": f"interference:{a}:{b}",
                                "category": "interference",
                                "severity": "fail",
                                "node_ids": [a, b],
                                "feature_id": f"{a}__{b}",
                                "margin": {"value": round(-vol, 4), "unit": "mm**3"},
                                "message": f"Solid interference of {vol:.3f} mm^3 between {a} and {b}.",
                            }
                        )
                        min_clearance_found = 0.0
                    else:
                        dist = _min_distance_mm(shapes[a], shapes[b])
                        min_clearance_found = (
                            dist
                            if min_clearance_found is None
                            else min(min_clearance_found, dist)
                        )
                        margin = dist - min_clearance_req_mm
                        sev = "pass" if margin >= 0 else "warn"
                        clearance_pairs.append(
                            {
                                "part_a": a,
                                "part_b": b,
                                "clearance_mm": round(dist, 4),
                                "engine": "ocp",
                            }
                        )
                        findings.append(
                            {
                                "id": f"clearance:{a}:{b}",
                                "category": "clearance",
                                "severity": sev,
                                "node_ids": [a, b],
                                "feature_id": f"{a}__{b}",
                                "margin": {"value": round(margin, 4), "unit": "mm"},
                                "message": f"Minimum clearance between {a} and {b} is {dist:.3f} mm (required >= {min_clearance_req_mm:.3f} mm).",
                            }
                        )
                else:
                    if active_engine == "fcl":
                        collides, pen_mm, dist = _fcl_pair_check(
                            fcl_objects[a], fcl_objects[b]
                        )
                    else:
                        collides, pen_mm, dist = _trimesh_pair_check(
                            meshes[a], meshes[b]
                        )
                    if collides:
                        interference_pairs.append(
                            {
                                "part_a": a,
                                "part_b": b,
                                "penetration_depth_mm": round(pen_mm, 4),
                                "engine": active_engine,
                            }
                        )
                        findings.append(
                            {
                                "id": f"interference:{a}:{b}",
                                "category": "interference",
                                "severity": "fail",
                                "node_ids": [a, b],
                                "feature_id": f"{a}__{b}",
                                "margin": {"value": round(-pen_mm, 4), "unit": "mm"},
                                "message": f"Mesh interference ({active_engine}) between {a} and {b} (penetration {pen_mm:.3f} mm).",
                            }
                        )
                        min_clearance_found = 0.0
                    else:
                        min_clearance_found = (
                            dist
                            if min_clearance_found is None
                            else min(min_clearance_found, dist)
                        )
                        margin = dist - min_clearance_req_mm
                        sev = "pass" if margin >= 0 else "warn"
                        clearance_pairs.append(
                            {
                                "part_a": a,
                                "part_b": b,
                                "clearance_mm": round(dist, 4),
                                "engine": active_engine,
                            }
                        )
                        findings.append(
                            {
                                "id": f"clearance:{a}:{b}",
                                "category": "clearance",
                                "severity": sev,
                                "node_ids": [a, b],
                                "feature_id": f"{a}__{b}",
                                "margin": {"value": round(margin, 4), "unit": "mm"},
                                "message": f"Minimum clearance ({active_engine}) between {a} and {b} is {dist:.3f} mm (required >= {min_clearance_req_mm:.3f} mm).",
                            }
                        )

        # Per-part wall thickness & overhang angle checks
        overhangs: list[dict[str, Any]] = []
        total_overhang_area = 0.0
        max_overhang_deg = 0.0
        min_wall_found: float | None = None

        for pid, shp in shapes.items():
            wall_mm = _estimate_min_wall_thickness_mm(shp)
            min_wall_found = (
                wall_mm if min_wall_found is None else min(min_wall_found, wall_mm)
            )
            wall_margin = wall_mm - min_wall_req_mm
            findings.append(
                {
                    "id": f"wall:{pid}",
                    "category": "wall_thickness",
                    "severity": "pass" if wall_margin >= 0 else "fail",
                    "node_ids": [pid],
                    "feature_id": "min_wall",
                    "margin": {"value": round(wall_margin, 4), "unit": "mm"},
                    "message": f"Estimated min wall thickness on {pid} is {wall_mm:.3f} mm (limit {min_wall_req_mm:.3f} mm).",
                }
            )

            oh = _inspect_overhangs(shp, build_dir, max_overhang_req_deg)
            total_overhang_area += oh["overhang_area_mm2"]
            max_overhang_deg = max(max_overhang_deg, oh["max_overhang_angle_deg"])
            overhangs.append({"part_id": pid, **oh})
            if oh["overhang_area_mm2"] > 0:
                findings.append(
                    {
                        "id": f"overhang:{pid}",
                        "category": "overhang",
                        "severity": "warn",
                        "node_ids": [pid],
                        "feature_id": "overhang_faces",
                        "margin": {
                            "value": round(
                                max_overhang_req_deg - oh["max_overhang_angle_deg"], 2
                            ),
                            "unit": "deg",
                        },
                        "message": f"{pid} has {oh['overhang_area_mm2']:.2f} mm^2 of unsupported overhang > {max_overhang_req_deg:.1f} deg.",
                    }
                )

        # Optional hole-to-edge & boss-to-wall feature checks
        for feat in config.get("feature_checks", []):
            fid = str(feat.get("id", "feature"))
            nid = str(feat.get("node_id", "root"))
            kind = str(feat.get("kind", "hole_to_edge"))
            measured = float(as_quantity(feat["measured"]).to("mm").magnitude)
            required = float(
                as_quantity(
                    feat.get("minimum", {"value": min_wall_req_mm, "unit": "mm"})
                )
                .to("mm")
                .magnitude
            )
            margin = measured - required
            findings.append(
                {
                    "id": f"{kind}:{fid}",
                    "category": kind,
                    "severity": "pass" if margin >= 0 else "fail",
                    "node_ids": [nid],
                    "feature_id": fid,
                    "margin": {"value": round(margin, 4), "unit": "mm"},
                    "message": f"{kind} {fid} is {measured:.3f} mm (minimum {required:.3f} mm).",
                }
            )

        # 2. Tolerance stack-ups, ISO 286 fits, FDM shrinkage, and heat-set insert bosses
        stackup_results: list[dict[str, Any]] = []
        for s_spec in config.get("stackups", []):
            summary, finding = evaluate_tolerance_stack(s_spec, workshop=workshop)
            stackup_results.append(summary)
            findings.append(finding)

        iso_fits: list[dict[str, Any]] = []
        for f_spec in config.get("iso_fits", []):
            summary, finding = evaluate_iso286_fit(f_spec, workshop=workshop)
            iso_fits.append(summary)
            findings.append(finding)

        shrinkage_results: list[dict[str, Any]] = []
        for sh_spec in config.get("fdm_shrinkage", []):
            summary, finding = evaluate_fdm_shrinkage(sh_spec, workshop=workshop)
            shrinkage_results.append(summary)
            findings.append(finding)

        insert_boss_results: list[dict[str, Any]] = []
        for b_spec in config.get("insert_bosses", []):
            summary, finding = evaluate_heat_set_boss(b_spec, workshop=workshop)
            insert_boss_results.append(summary)
            findings.append(finding)

        # 3. Tool-accessibility keep-out envelopes & linear insertion-path checks (DFA)
        tool_access_results: list[dict[str, Any]] = []
        tool_collisions = 0
        min_tool_clearance: float | None = None

        for t_spec in config.get("tool_access", []):
            if not _ocp_available():
                raise AdapterError(
                    "OCP/CadQuery is required for tool_access envelope checks"
                )
            tid = str(t_spec.get("id", f"tool_{len(tool_access_results)}"))
            exclude = {str(x) for x in t_spec.get("exclude_parts", [])}
            env_shape = _make_tool_envelope_shape(t_spec)
            env_mesh = (
                _ocp_shape_to_trimesh(env_shape, deflection=mesh_deflection)
                if active_engine in ("trimesh", "fcl")
                else None
            )
            env_fcl = (
                _fcl_build_object(env_mesh)
                if active_engine == "fcl" and env_mesh is not None
                else None
            )
            collided_with: list[str] = []
            closest = float("inf")
            for pid in part_ids:
                if pid in exclude:
                    continue
                if active_engine == "ocp":
                    vol = _boolean_intersection_volume_mm3(env_shape, shapes[pid])
                    if vol > 1e-4:
                        collided_with.append(pid)
                        closest = 0.0
                    else:
                        d = _min_distance_mm(env_shape, shapes[pid])
                        closest = min(closest, d)
                elif active_engine == "fcl":
                    collides, _pen, d = _fcl_pair_check(env_fcl, fcl_objects[pid])
                    if collides:
                        collided_with.append(pid)
                        closest = 0.0
                    else:
                        closest = min(closest, d)
                else:
                    collides, _pen, d = _trimesh_pair_check(env_mesh, meshes[pid])
                    if collides:
                        collided_with.append(pid)
                        closest = 0.0
                    else:
                        closest = min(closest, d)
            if math.isinf(closest):
                closest = 0.0
            min_tool_clearance = (
                closest
                if min_tool_clearance is None
                else min(min_tool_clearance, closest)
            )
            if collided_with:
                tool_collisions += 1
            sev = (
                "fail"
                if collided_with
                else ("pass" if closest >= min_clearance_req_mm else "warn")
            )
            tool_access_results.append(
                {
                    "id": tid,
                    "tool": str(t_spec.get("tool", "hex_driver")),
                    "collided_parts": collided_with,
                    "min_clearance_mm": round(closest, 4),
                    "severity": sev,
                }
            )
            findings.append(
                {
                    "id": f"tool_access:{tid}",
                    "category": "tool_accessibility",
                    "severity": sev,
                    "node_ids": [str(t_spec.get("node_id", tid))],
                    "feature_id": tid,
                    "margin": {
                        "value": round(closest - min_clearance_req_mm, 4),
                        "unit": "mm",
                    },
                    "message": (
                        f"Tool {t_spec.get('tool', 'hex_driver')} at {tid} collides with {collided_with}."
                        if collided_with
                        else f"Tool {t_spec.get('tool', 'hex_driver')} at {tid} has {closest:.3f} mm clearance."
                    ),
                }
            )

        # Linear insertion path checks in assembly sequence order
        insertion_results: list[dict[str, Any]] = []
        insertion_collisions = 0
        installed: list[str] = []

        for step in config.get("assembly_sequence", []):
            pid = str(step["part_id"])
            if pid not in part_ids:
                raise AdapterError(
                    f"assembly_sequence references unknown part_id {pid!r}"
                )
            vec = [float(v) for v in step.get("insertion_vector", [0.0, 0.0, 1.0])]
            vnorm = math.sqrt(sum(c * c for c in vec)) or 1.0
            ux, uy, uz = vec[0] / vnorm, vec[1] / vnorm, vec[2] / vnorm
            distance_mm = float(
                as_quantity(step.get("distance", {"value": 30.0, "unit": "mm"}))
                .to("mm")
                .magnitude
            )
            num_steps = max(3, int(step.get("samples", 6)))

            blocked_by: list[str] = []
            for k in range(1, num_steps + 1):
                frac = k / num_steps
                dx, dy, dz = (
                    ux * distance_mm * frac,
                    uy * distance_mm * frac,
                    uz * distance_mm * frac,
                )
                if active_engine == "ocp":
                    moved = _translate_shape(shapes[pid], dx, dy, dz)
                    for prev_id in installed:
                        if prev_id in blocked_by:
                            continue
                        if (
                            _boolean_intersection_volume_mm3(moved, shapes[prev_id])
                            > 1e-4
                        ):
                            blocked_by.append(prev_id)
                elif active_engine == "fcl":
                    moved_fcl = _fcl_build_object(meshes[pid], translation=(dx, dy, dz))
                    for prev_id in installed:
                        if prev_id in blocked_by:
                            continue
                        collides, _pen, _d = _fcl_pair_check(
                            moved_fcl, fcl_objects[prev_id]
                        )
                        if collides:
                            blocked_by.append(prev_id)
                else:
                    moved_mesh = meshes[pid].copy()
                    moved_mesh.apply_translation([dx, dy, dz])
                    for prev_id in installed:
                        if prev_id in blocked_by:
                            continue
                        collides, _pen, _d = _trimesh_pair_check(
                            moved_mesh, meshes[prev_id]
                        )
                        if collides:
                            blocked_by.append(prev_id)

            if blocked_by:
                insertion_collisions += 1
            sev = "fail" if blocked_by else "pass"
            insertion_results.append(
                {
                    "part_id": pid,
                    "installed_before": list(installed),
                    "blocked_by": blocked_by,
                    "distance_mm": distance_mm,
                    "severity": sev,
                }
            )
            findings.append(
                {
                    "id": f"insertion:{pid}",
                    "category": "insertion_path",
                    "severity": sev,
                    "node_ids": [pid],
                    "feature_id": "linear_insertion",
                    "margin": {"value": -1.0 if blocked_by else 1.0, "unit": "mm"},
                    "message": (
                        f"Linear insertion of {pid} is blocked by {blocked_by}."
                        if blocked_by
                        else f"Linear insertion of {pid} ({distance_mm:.1f} mm) is collision-free."
                    ),
                }
            )
            installed.append(pid)

        fail_count = sum(1 for f in findings if f["severity"] == "fail")
        warn_count = sum(1 for f in findings if f["severity"] == "warn")
        pass_count = sum(1 for f in findings if f["severity"] == "pass")
        findings_status = "fail" if fail_count else ("warn" if warn_count else "pass")

        metrics: dict[str, Quantity] = {
            "interference_count": Quantity(value=len(interference_pairs), unit="count"),
            "overhang_area": Quantity(
                value=round(total_overhang_area, 4), unit="mm**2"
            ),
            "max_overhang_angle": Quantity(
                value=round(max_overhang_deg, 2), unit="deg"
            ),
            "tool_access_collisions": Quantity(value=tool_collisions, unit="count"),
            "insertion_collisions": Quantity(value=insertion_collisions, unit="count"),
            "fail_findings": Quantity(value=fail_count, unit="count"),
            "warn_findings": Quantity(value=warn_count, unit="count"),
            "pass_findings": Quantity(value=pass_count, unit="count"),
        }
        if active_engine == "ocp":
            metrics["max_interference_volume"] = Quantity(
                value=round(max_interference_vol, 4), unit="mm**3"
            )
        if min_clearance_found is not None:
            metrics["min_clearance"] = Quantity(
                value=round(min_clearance_found, 4), unit="mm"
            )
        if min_wall_found is not None:
            metrics["min_wall_thickness"] = Quantity(
                value=round(min_wall_found, 4), unit="mm"
            )
        if min_tool_clearance is not None:
            metrics["min_tool_clearance"] = Quantity(
                value=round(min_tool_clearance, 4), unit="mm"
            )
        if stackup_results:
            metrics["stackup_worst_case_min_gap"] = Quantity(
                value=min(s["worst_case"]["min"]["value"] for s in stackup_results),
                unit="mm",
            )
            metrics["stackup_rss_min_gap"] = Quantity(
                value=min(s["rss"]["min"]["value"] for s in stackup_results), unit="mm"
            )
            metrics["stackup_mc_yield_pct"] = Quantity(
                value=min(s["monte_carlo"]["yield_pct"] for s in stackup_results),
                unit="dimensionless",
            )

        applied_transform_count = sum(
            1
            for placement in part_placements
            for transform in placement["transforms"]
            if not _transform_is_identity(transform)
        )
        placement_records = [
            {
                "part_id": placement["part_id"],
                "source": placement["source"],
                "transforms_leaf_to_root": [
                    transform.model_dump(mode="json", exclude_none=True)
                    for transform in placement["transforms"]
                ],
            }
            for placement in part_placements
        ]
        report_payload = {
            "adapter": self.name,
            "backend": "native",
            "requested_backend": backend,
            "workshop_id": workshop.id if workshop else None,
            "workshop_sha256": workshop_sha256,
            "collision_engine": active_engine,
            "requested_collision_engine": requested_engine,
            "part_input_mode": part_input_mode,
            "apply_spine_transforms": apply_spine_transforms,
            "applied_transform_count": applied_transform_count,
            "part_placements": placement_records,
            "findings_status": findings_status,
            "review_status": "unreviewed",
            "optional_dependencies": optional_deps,
            "mesh_checks": mesh_checks,
            "summary": {
                "pass": pass_count,
                "warn": warn_count,
                "fail": fail_count,
                "interference_count": len(interference_pairs),
                "tool_access_collisions": tool_collisions,
                "insertion_collisions": insertion_collisions,
            },
            "interference_pairs": interference_pairs,
            "clearance_pairs": clearance_pairs,
            "overhangs": overhangs,
            "stackups": stackup_results,
            "iso_fits": iso_fits,
            "fdm_shrinkage": shrinkage_results,
            "insert_bosses": insert_boss_results,
            "tool_access": tool_access_results,
            "insertion_paths": insertion_results,
            "findings": findings,
        }
        report_path = context.run_dir / "geometric-dfm-report.json"
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(
            json.dumps(report_payload, indent=2) + "\n", encoding="utf-8"
        )
        report_art = make_artifact(
            report_path, context.project_dir, "geometric-dfm-report", "application/json"
        )

        metric_dicts = {k: v.model_dump(mode="json") for k, v in metrics.items()}
        reqs = [
            r for r in requirement_rows(context.spine) if r.get("adapter") == self.name
        ]
        req_results = [
            RequirementResult.model_validate(
                evaluate_requirement(row, metric_dicts, [report_art.path])
            )
            for row in reqs
        ]
        requirement_status = (
            summarize_status([r.model_dump(mode="json") for r in req_results])
            if req_results
            else "unverified"
        )
        verification_status = (
            "error"
            if requirement_status == "error"
            else "fail"
            if fail_count
            else requirement_status
        )

        return AdapterResult(
            metrics=metrics,
            requirement_results=req_results,
            artifacts=[report_art],
            inputs=inputs,
            metadata={
                "available": True,
                "backend": "native",
                "verification_status": verification_status,
                "workshop_id": workshop.id if workshop else None,
                "workshop_sha256": workshop_sha256,
                "collision_engine": active_engine,
                "requested_collision_engine": requested_engine,
                "part_input_mode": part_input_mode,
                "apply_spine_transforms": apply_spine_transforms,
                "applied_transform_count": applied_transform_count,
                "findings_status": findings_status,
                "review_status": "unreviewed",
                "findings_count": len(findings),
                "fail_findings": fail_count,
                "warn_findings": warn_count,
            },
            command=["geometric_dfm", workshop.id if workshop else "standalone"],
        )
