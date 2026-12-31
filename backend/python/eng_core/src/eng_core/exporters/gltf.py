"""Write a self-contained glTF 2.0 scene from adapter-neutral geometry."""

from __future__ import annotations

import base64
import json
import math
import struct
from pathlib import Path
from typing import Any

from ..geometry import BuiltNode, Geometry
from ..models import Transform
from ..units import as_quantity


def _require_finite(value: float, label: str, node_id: str) -> float:
    if not math.isfinite(value):
        raise ValueError(f"Node {node_id!r} has non-finite {label}: {value!r}")
    return value


def _quaternion(transform: Transform, node_id: str) -> list[float]:
    if transform.rotation is None:
        return [0.0, 0.0, 0.0, 1.0]
    angle_rad = _require_finite(
        math.radians(float(as_quantity(transform.rotation.angle).to("deg").magnitude)),
        "rotation angle",
        node_id,
    )
    raw = transform.rotation.axis
    ax = _require_finite(float(raw.x), "rotation axis x", node_id)
    ay = _require_finite(float(raw.y), "rotation axis y", node_id)
    az = _require_finite(float(raw.z), "rotation axis z", node_id)
    length = math.sqrt(ax * ax + ay * ay + az * az)
    if length == 0.0:
        if abs(angle_rad) > 1e-12:
            raise ValueError(
                f"Node {node_id!r} has a nonzero rotation with a zero rotation axis"
            )
        return [0.0, 0.0, 0.0, 1.0]
    half_angle = angle_rad / 2
    sine = math.sin(half_angle)
    return [
        ax / length * sine,
        ay / length * sine,
        az / length * sine,
        math.cos(half_angle),
    ]


def _translation(transform: Transform, node_id: str) -> list[float]:
    if transform.translation is None:
        return [0.0, 0.0, 0.0]
    return [
        _require_finite(
            float(as_quantity(value).to("m").magnitude), f"translation.{axis}", node_id
        )
        for axis, value in (
            ("x", transform.translation.x),
            ("y", transform.translation.y),
            ("z", transform.translation.z),
        )
    ]


_Vector3 = tuple[float, float, float]


def _subtract(a: _Vector3, b: _Vector3) -> _Vector3:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _cross(a: _Vector3, b: _Vector3) -> _Vector3:
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def _dot(a: _Vector3, b: _Vector3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _unit(vector: _Vector3) -> _Vector3:
    length = math.sqrt(_dot(vector, vector))
    if length == 0:
        return (0.0, 0.0, 0.0)
    return (vector[0] / length, vector[1] / length, vector[2] / length)


def _angle_between(a: _Vector3, b: _Vector3) -> float:
    length_a = math.sqrt(_dot(a, a))
    length_b = math.sqrt(_dot(b, b))
    if length_a == 0 or length_b == 0:
        return 0.0
    cosine = max(-1.0, min(1.0, _dot(a, b) / (length_a * length_b)))
    return math.acos(cosine)


def _creased_mesh(
    geometry: Geometry, *, crease_angle_degrees: float = 32.0
) -> tuple[list[_Vector3], list[_Vector3], list[tuple[int, int, int]]]:
    """Split sharp corners and area/angle-weight normals only across smooth faces."""
    face_normals: list[_Vector3] = []
    incident: list[list[tuple[int, float]]] = [[] for _ in geometry.vertices]
    for triangle in geometry.triangles:
        a, b, c = (geometry.vertices[index] for index in triangle)
        face_index = len(face_normals)
        cross = _cross(_subtract(b, a), _subtract(c, a))
        area2 = math.sqrt(_dot(cross, cross))
        face_normals.append(_unit(cross))
        angles = (
            _angle_between(_subtract(b, a), _subtract(c, a)),
            _angle_between(_subtract(c, b), _subtract(a, b)),
            _angle_between(_subtract(a, c), _subtract(b, c)),
        )
        weight_scale = (area2 * area2) if area2 > 1e-12 else 1e-24
        for index, angle in zip(triangle, angles, strict=True):
            incident[index].append((face_index, angle * weight_scale))

    positions: list[_Vector3] = []
    normals: list[_Vector3] = []
    triangles: list[tuple[int, int, int]] = []
    vertex_map: dict[tuple[int, _Vector3], int] = {}
    crease_cosine = math.cos(math.radians(crease_angle_degrees))
    for face_index, triangle in enumerate(geometry.triangles):
        reference = face_normals[face_index]
        row: list[int] = []
        for index in triangle:
            accumulated = [0.0, 0.0, 0.0]
            for other_face, weight in incident[index]:
                other = face_normals[other_face]
                if _dot(reference, other) < crease_cosine:
                    continue
                for component in range(3):
                    accumulated[component] += other[component] * weight
            normal = _unit((accumulated[0], accumulated[1], accumulated[2]))
            if normal == (0.0, 0.0, 0.0):
                normal = reference
            rounded = (
                round(normal[0], 12),
                round(normal[1], 12),
                round(normal[2], 12),
            )
            key = (index, rounded)
            new_index = vertex_map.get(key)
            if new_index is None:
                new_index = len(positions)
                vertex_map[key] = new_index
                positions.append(geometry.vertices[index])
                normals.append(normal)
            row.append(new_index)
        triangles.append((row[0], row[1], row[2]))
    return positions, normals, triangles


_MaterialPbr = tuple[tuple[float, float, float, float], float, float, str | None]

_DEFAULT_MATERIAL_PBR: _MaterialPbr = ((0.55, 0.65, 0.75, 1.0), 0.1, 0.65, None)

# Physically calibrated sRGB-linear PBR presets by engineering material family.
# Ordered from most specific tokens to broader material families.
_MATERIAL_PBR_RULES: tuple[tuple[tuple[str, ...], _MaterialPbr], ...] = (
    # Carbon fiber & fiber-reinforced composites
    (
        (
            "pa6-cf",
            "petg-cf",
            "pa-cf",
            "carbon-fiber",
            "carbon_fiber",
            "carbon fiber",
            "carbontube",
            "cfrp",
        ),
        ((0.14, 0.16, 0.19, 1.0), 0.15, 0.34, None),
    ),
    # Electronics / PCB substrates
    (("fr-4", "fr4", "pcb", "pcba"), ((0.11, 0.36, 0.22, 1.0), 0.08, 0.38, None)),
    # Non-ferrous metals
    (("copper", "c110"), ((0.90, 0.56, 0.42, 1.0), 0.96, 0.26, None)),
    (("brass", "c360", "bronze"), ((0.85, 0.69, 0.34, 1.0), 0.94, 0.25, None)),
    (("titanium", "ti-6al-4v", "ti64"), ((0.58, 0.57, 0.55, 1.0), 0.90, 0.32, None)),
    (
        ("aluminum", "aluminium", "6061", "7075", "5052", "al-"),
        ((0.82, 0.84, 0.87, 1.0), 0.92, 0.28, None),
    ),
    # Stainless & alloy steels
    (
        ("stainless", "304", "316", "17-4ph", "a2-70", "a4-80"),
        ((0.70, 0.71, 0.73, 1.0), 0.94, 0.25, None),
    ),
    (
        ("12.9", "10.9", "class-12-9", "class-10-9", "black-oxide"),
        ((0.22, 0.24, 0.27, 1.0), 0.84, 0.38, None),
    ),
    (
        ("steel", "4140", "52100", "s235", "class-8-8"),
        ((0.54, 0.56, 0.59, 1.0), 0.88, 0.36, None),
    ),
    # Clear / optical polymers & glass
    (
        ("glass", "optical", "acrylic", "pmma"),
        ((0.86, 0.93, 0.97, 0.42), 0.02, 0.06, "BLEND"),
    ),
    (("polycarbonate", "bambu-pc"), ((0.84, 0.89, 0.94, 0.52), 0.02, 0.12, "BLEND")),
    # Elastomers & foams
    (("silicone", "rubber", "tpu"), ((0.18, 0.19, 0.21, 1.0), 0.0, 0.80, None)),
    (("foam", "epp", "eva"), ((0.24, 0.25, 0.27, 1.0), 0.0, 0.86, None)),
    # Engineering & 3D-printed polymers
    (("acetal", "pom", "delrin"), ((0.90, 0.91, 0.90, 1.0), 0.0, 0.36, None)),
    (("nylon", "pa66", "pa6", "pa12"), ((0.80, 0.79, 0.75, 1.0), 0.0, 0.56, None)),
    (("petg",), ((0.26, 0.48, 0.68, 1.0), 0.0, 0.30, None)),
    (("pla",), ((0.78, 0.80, 0.83, 1.0), 0.0, 0.40, None)),
    (("abs",), ((0.25, 0.27, 0.30, 1.0), 0.0, 0.38, None)),
    (("asa",), ((0.34, 0.37, 0.41, 1.0), 0.0, 0.48, None)),
    (("hdpe", "pvc", "pva"), ((0.84, 0.85, 0.83, 1.0), 0.0, 0.46, None)),
    # Wood & organic stock
    (("walnut",), ((0.36, 0.24, 0.16, 1.0), 0.0, 0.52, None)),
    (
        ("oak", "birch", "plywood", "ply", "wood", "pine", "mdf"),
        ((0.72, 0.57, 0.38, 1.0), 0.0, 0.62, None),
    ),
)


def _parse_hex_color(value: Any) -> tuple[float, float, float] | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if len(cleaned) == 7 and cleaned.startswith("#"):
        try:
            r = int(cleaned[1:3], 16) / 255.0
            g = int(cleaned[3:5], 16) / 255.0
            b = int(cleaned[5:7], 16) / 255.0
            return (r, g, b)
        except ValueError:
            return None
    return None


def _node_material_id(built: BuiltNode) -> str | None:
    raw = built.node.parameters.get("material")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    meta_raw = built.node.metadata.get("material")
    if isinstance(meta_raw, str) and meta_raw.strip():
        return meta_raw.strip()
    return None


def _node_color_override(built: BuiltNode) -> tuple[float, float, float] | None:
    for source in (built.node.parameters, built.node.metadata):
        parsed = _parse_hex_color(source.get("color"))
        if parsed is not None:
            return parsed
    return None


def _resolve_material_pbr(
    material_id: str | None, color_override: tuple[float, float, float] | None
) -> tuple[str, _MaterialPbr]:
    if not material_id and color_override is None:
        return ("EngineeringDefault", _DEFAULT_MATERIAL_PBR)
    base_pbr = _DEFAULT_MATERIAL_PBR
    if material_id:
        lowered = material_id.lower()
        if lowered == "pc" or lowered.endswith("-pc"):
            base_pbr = ((0.84, 0.89, 0.94, 0.52), 0.02, 0.12, "BLEND")
        elif lowered == "al":
            base_pbr = ((0.82, 0.84, 0.87, 1.0), 0.92, 0.28, None)
        else:
            for tokens, pbr in _MATERIAL_PBR_RULES:
                if any(token in lowered for token in tokens):
                    base_pbr = pbr
                    break
    rgba, metallic, roughness, alpha_mode = base_pbr
    if color_override is not None:
        rgba = (color_override[0], color_override[1], color_override[2], rgba[3])
    name = material_id or "CustomColor"
    if color_override is not None and material_id:
        name = f"{material_id}_#{int(color_override[0] * 255):02x}{int(color_override[1] * 255):02x}{int(color_override[2] * 255):02x}"
    return (name, (rgba, metallic, roughness, alpha_mode))


def export_gltf(
    build: BuiltNode, path: Path, *, run_id: str, spine_sha256: str
) -> None:
    binary = bytearray()
    buffer_views: list[dict[str, Any]] = []
    accessors: list[dict[str, Any]] = []
    meshes: list[dict[str, Any]] = []
    nodes: list[dict[str, Any]] = []
    materials: list[dict[str, Any]] = []
    material_indices: dict[str, int] = {}

    def get_material_index(built: BuiltNode) -> int:
        mat_id = _node_material_id(built)
        color_override = _node_color_override(built)
        name, (rgba, metallic, roughness, alpha_mode) = _resolve_material_pbr(
            mat_id, color_override
        )
        existing = material_indices.get(name)
        if existing is not None:
            return existing
        entry: dict[str, Any] = {
            "name": name,
            "pbrMetallicRoughness": {
                "baseColorFactor": [rgba[0], rgba[1], rgba[2], rgba[3]],
                "metallicFactor": metallic,
                "roughnessFactor": roughness,
            },
        }
        if alpha_mode is not None:
            entry["alphaMode"] = alpha_mode
        idx = len(materials)
        materials.append(entry)
        material_indices[name] = idx
        return idx

    def align() -> None:
        while len(binary) % 4:
            binary.append(0)

    def add_view(data: bytes, target: int) -> int:
        align()
        offset = len(binary)
        binary.extend(data)
        buffer_views.append(
            {
                "buffer": 0,
                "byteOffset": offset,
                "byteLength": len(data),
                "target": target,
            }
        )
        return len(buffer_views) - 1

    def add_mesh(geometry: Geometry, node_id: str, material_index: int) -> int:
        metric = geometry.converted("m")
        if not metric.vertices or not metric.triangles:
            raise ValueError(
                f"Node {node_id!r} mesh requires non-empty vertices and triangles"
            )
        vertex_count = len(metric.vertices)
        for vertex in metric.vertices:
            for component in vertex:
                _require_finite(float(component), "mesh vertex", node_id)
        for triangle in metric.triangles:
            if len(triangle) != 3:
                raise ValueError(
                    f"Node {node_id!r} mesh triangle must have 3 indices, got {len(triangle)}"
                )
            for index in triangle:
                if index < 0 or index >= vertex_count:
                    raise ValueError(
                        f"Node {node_id!r} mesh triangle index {index} is out of bounds "
                        f"for {vertex_count} vertices"
                    )
        if metric.normals is not None and len(metric.normals) == vertex_count:
            positions = list(metric.vertices)
            normals = []
            for raw_normal in metric.normals:
                nx = _require_finite(float(raw_normal[0]), "mesh normal", node_id)
                ny = _require_finite(float(raw_normal[1]), "mesh normal", node_id)
                nz = _require_finite(float(raw_normal[2]), "mesh normal", node_id)
                unit_n = _unit((nx, ny, nz))
                normals.append(unit_n if unit_n != (0.0, 0.0, 0.0) else (0.0, 0.0, 1.0))
            triangles = list(metric.triangles)
        else:
            positions, normals, triangles = _creased_mesh(metric)
        flat_positions = [component for vertex in positions for component in vertex]
        flat_normals = [component for vertex in normals for component in vertex]
        flat_indices = [index for triangle in triangles for index in triangle]
        position_view = add_view(
            struct.pack("<" + "f" * len(flat_positions), *flat_positions), 34962
        )
        normal_view = add_view(
            struct.pack("<" + "f" * len(flat_normals), *flat_normals), 34962
        )
        index_view = add_view(
            struct.pack("<" + "I" * len(flat_indices), *flat_indices), 34963
        )
        position_accessor = len(accessors)
        accessors.append(
            {
                "bufferView": position_view,
                "componentType": 5126,
                "count": len(positions),
                "type": "VEC3",
                "min": [
                    min((vertex[i] for vertex in positions), default=0.0)
                    for i in range(3)
                ],
                "max": [
                    max((vertex[i] for vertex in positions), default=0.0)
                    for i in range(3)
                ],
            }
        )
        normal_accessor = len(accessors)
        accessors.append(
            {
                "bufferView": normal_view,
                "componentType": 5126,
                "count": len(normals),
                "type": "VEC3",
            }
        )
        index_accessor = len(accessors)
        accessors.append(
            {
                "bufferView": index_view,
                "componentType": 5125,
                "count": len(flat_indices),
                "type": "SCALAR",
            }
        )
        meshes.append(
            {
                "primitives": [
                    {
                        "attributes": {
                            "POSITION": position_accessor,
                            "NORMAL": normal_accessor,
                        },
                        "indices": index_accessor,
                        "material": material_index,
                        "mode": 4,
                    }
                ]
            }
        )
        return len(meshes) - 1

    def add_node(built: BuiltNode) -> int:
        index = len(nodes)
        nodes.append({})
        node_id = built.node.id
        scale = _require_finite(float(built.node.transform.scale), "scale", node_id)
        mat_id = _node_material_id(built)
        extras: dict[str, Any] = {
            "nodeId": node_id,
            "nodeKind": built.node.kind.value,
            "verificationStatus": built.node.verification.status.value,
        }
        if mat_id is not None:
            extras["material"] = mat_id
        node: dict[str, Any] = {
            "name": node_id,
            "translation": _translation(built.node.transform, node_id),
            "rotation": _quaternion(built.node.transform, node_id),
            "scale": [scale] * 3,
            "extras": extras,
        }
        if built.geometry is not None and (
            built.geometry.vertices or built.geometry.triangles
        ):
            node["mesh"] = add_mesh(built.geometry, node_id, get_material_index(built))
        child_indices = [add_node(child) for child in built.children]
        if child_indices:
            node["children"] = child_indices
        nodes[index] = node
        return index

    root_index = add_node(build)
    # glTF viewers conventionally use Y-up; the spine and USD scene use Z-up.
    nodes.insert(
        0,
        {
            "name": "EngineeringToolkit_ZupToYup",
            "rotation": [-math.sqrt(0.5), 0, 0, math.sqrt(0.5)],
            "children": [root_index + 1],
        },
    )
    # add_node indices were created before the wrapper insertion; shift all child/mesh node references.
    for node in nodes[1:]:
        if "children" in node:
            node["children"] = [child + 1 for child in node["children"]]
    # The wrapper's child was already shifted above; restore it after the general shift.
    nodes[0]["children"] = [root_index + 1]
    document = {
        "asset": {
            "version": "2.0",
            "generator": "eng_core 0.1.0",
            "extras": {"upAxisBeforeConversion": "Z"},
        },
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": materials
        or [
            {
                "name": "EngineeringDefault",
                "pbrMetallicRoughness": {
                    "baseColorFactor": [0.55, 0.65, 0.75, 1],
                    "metallicFactor": 0.1,
                    "roughnessFactor": 0.65,
                },
            }
        ],
        "accessors": accessors,
        **(
            {
                "bufferViews": buffer_views,
                "buffers": [
                    {
                        "byteLength": len(binary),
                        "uri": "data:application/octet-stream;base64,"
                        + base64.b64encode(binary).decode("ascii"),
                    }
                ],
            }
            if len(binary) > 0
            else {}
        ),
        "extras": {
            "runId": run_id,
            "spineSha256": spine_sha256,
            "sourceOfTruth": "spine.yaml",
        },
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(document, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )
