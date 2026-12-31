"""Self-contained USDA scene with recursive structure and UsdPhysics metadata."""

from __future__ import annotations

import json
import math
import re
from collections.abc import Iterable
from pathlib import Path

from ..geometry import BuiltNode, Geometry
from ..models import Transform
from ..units import as_quantity


def _name(value: str) -> str:
    name = re.sub(r"[^A-Za-z0-9_]", "_", value)
    return name if name and not name[0].isdigit() else "N_" + name


def _quote(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def _require_finite(value: float, label: str, node_id: str) -> float:
    if not math.isfinite(value):
        raise ValueError(f"Node {node_id!r} has non-finite {label}: {value!r}")
    return value


def _number(value: float) -> str:
    if not math.isfinite(value):
        raise ValueError(f"Non-finite float cannot be exported to USDA: {value!r}")
    return f"{value:.9g}"


def _vector(values: Iterable[float]) -> str:
    return "(" + ", ".join(_number(float(value)) for value in values) + ")"


def _translation(transform: Transform, node_id: str) -> tuple[float, float, float]:
    if transform.translation is None:
        return (0.0, 0.0, 0.0)
    return (
        _require_finite(
            float(as_quantity(transform.translation.x).to("m").magnitude),
            "translation.x",
            node_id,
        ),
        _require_finite(
            float(as_quantity(transform.translation.y).to("m").magnitude),
            "translation.y",
            node_id,
        ),
        _require_finite(
            float(as_quantity(transform.translation.z).to("m").magnitude),
            "translation.z",
            node_id,
        ),
    )


def _orientation(
    transform: Transform, node_id: str
) -> tuple[float, float, float, float]:
    if transform.rotation is None:
        return (1.0, 0.0, 0.0, 0.0)
    angle_rad = _require_finite(
        math.radians(float(as_quantity(transform.rotation.angle).to("deg").magnitude)),
        "rotation angle",
        node_id,
    )
    axis = transform.rotation.axis
    ax = _require_finite(float(axis.x), "rotation axis x", node_id)
    ay = _require_finite(float(axis.y), "rotation axis y", node_id)
    az = _require_finite(float(axis.z), "rotation axis z", node_id)
    length = math.sqrt(ax * ax + ay * ay + az * az)
    if length == 0.0:
        if abs(angle_rad) > 1e-12:
            raise ValueError(
                f"Node {node_id!r} has a nonzero rotation with a zero rotation axis"
            )
        return (1.0, 0.0, 0.0, 0.0)
    half_angle = angle_rad / 2
    sine = math.sin(half_angle)
    return (
        math.cos(half_angle),
        ax / length * sine,
        ay / length * sine,
        az / length * sine,
    )


def _mesh_lines(geometry: Geometry, indent: int, node_id: str) -> list[str]:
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
    prefix = "    " * indent
    lines = [
        prefix + 'def Mesh "Geometry" (',
        prefix
        + '    prepend apiSchemas = ["UsdPhysicsCollisionAPI", "UsdPhysicsMeshCollisionAPI"]',
        prefix + ")",
        prefix + "{",
        prefix + '    uniform token subdivisionScheme = "none"',
        prefix + '    uniform token physics:meshCollision:approximation = "convexHull"',
        prefix + "    bool physics:collision:enabled = 1",
        prefix
        + "    int[] faceVertexCounts = ["
        + ", ".join("3" for _ in metric.triangles)
        + "]",
        prefix
        + "    int[] faceVertexIndices = ["
        + ", ".join(str(index) for triangle in metric.triangles for index in triangle)
        + "]",
        prefix
        + "    point3f[] points = ["
        + ", ".join(_vector(vertex) for vertex in metric.vertices)
        + "]",
    ]
    if metric.vertices:
        bounds = metric.bounds()
        low = tuple(bounds[axis][0] for axis in "xyz")
        high = tuple(bounds[axis][1] for axis in "xyz")
        lines.append(
            prefix
            + "    float3[] extent = ["
            + _vector(low)
            + ", "
            + _vector(high)
            + "]"
        )
    lines.append(prefix + "}")
    return lines


def export_usda(
    build: BuiltNode, path: Path, *, run_id: str, spine_sha256: str
) -> None:
    lines = [
        "#usda 1.0",
        "(",
        '    defaultPrim = "EngineeringToolkit"',
        "    metersPerUnit = 1",
        '    upAxis = "Z"',
        ")",
        "",
        'def Xform "EngineeringToolkit" (',
        '    prepend apiSchemas = ["UsdPhysicsSceneAPI"]',
        "    customData = {",
        '        string generated_by = "eng_core 0.1.0"',
        f"        string run_id = {_quote(run_id)}",
        f"        string spine_sha256 = {_quote(spine_sha256)}",
        '        string physics_status = "unconfigured; assign mass and inertia before dynamics"',
        "    }",
        ")",
        "{",
        "    float3 physics:scene:gravityDirection = (0, 0, -1)",
        "    float physics:scene:gravityMagnitude = 9.81",
    ]
    used_names: set[str] = set()

    def add_node(built: BuiltNode, indent: int) -> None:
        prefix = "    " * indent
        base_name = _name(built.node.id)
        name = base_name
        suffix = 2
        while name in used_names:
            name = f"{base_name}_{suffix}"
            suffix += 1
        used_names.add(name)
        lines.extend(
            [
                prefix + f"def Xform {_quote(name)} (",
                prefix
                + '    prepend apiSchemas = ["UsdPhysicsRigidBodyAPI", "UsdPhysicsCollisionAPI"]',
                prefix + "    customData = {",
                prefix + f"        string node_id = {_quote(built.node.id)}",
                prefix + f"        string node_kind = {_quote(built.node.kind.value)}",
                prefix
                + f"        string verification_status = {_quote(built.node.verification.status.value)}",
                prefix + "    }",
                prefix + ")",
                prefix + "{",
                prefix
                + '    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient", "xformOp:scale"]',
                prefix
                + "    double3 xformOp:translate = "
                + _vector(_translation(built.node.transform, built.node.id)),
                prefix
                + "    quatf xformOp:orient = "
                + _vector(_orientation(built.node.transform, built.node.id)),
                prefix
                + "    float3 xformOp:scale = "
                + _vector(
                    (
                        _require_finite(
                            float(built.node.transform.scale), "scale", built.node.id
                        ),
                    )
                    * 3
                ),
                prefix + "    bool physics:rigidBody:enabled = 0",
                prefix + "    bool physics:collision:enabled = 1",
            ]
        )
        if built.geometry is not None and (
            built.geometry.vertices or built.geometry.triangles
        ):
            lines.extend(_mesh_lines(built.geometry, indent + 1, built.node.id))
        for child in built.children:
            add_node(child, indent + 1)
        lines.append(prefix + "}")

    add_node(build, 1)
    lines.extend(["}", ""])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines), encoding="utf-8")
