"""Direct Gmsh MSH2 ASCII to CalculiX static-case conversion, preflight, and surface extraction helpers."""

from __future__ import annotations

import math
import re
from collections import deque
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, overload

import pint

from ..units import as_quantity
from .base import AdapterError

_NODE_SET_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,79}$")
_ELEMENT_TYPE_RE = re.compile(r"\bTYPE\s*=\s*([A-Za-z0-9_]+)", re.IGNORECASE)
_SOLID_CALCULIX_TYPES = re.compile(r"^C3D(?:4|6|8|10|15|20)[A-Z0-9]*$", re.IGNORECASE)
_C3D4_FALLBACK_PATTERNS = (
    "nonpositive jacobian",
    "non-positive jacobian",
    "negative jacobian",
    "jacobian determinant",
    "distorted element",
    "too many cutbacks",
)
_TETRAHEDRA = {4: ("C3D4", 4), 11: ("C3D10", 10)}
_C3D10_NODE_ORDER = (0, 1, 2, 3, 4, 5, 6, 7, 9, 8)
_STANDARD_GRAVITY_M_S2 = 9.80665
# Gmsh normally writes boundary entities alongside solid elements. These
# lower-dimensional cells are valid MSH context, but are not CalculiX solids.
_LOWER_DIMENSIONAL = {
    1: 2,  # line
    2: 3,  # triangle
    3: 4,  # quadrangle
    8: 3,  # second-order line
    9: 6,  # second-order triangle
    10: 9,  # second-order quadrangle
    15: 1,  # point
    16: 8,  # second-order quadrangle
}


@dataclass(frozen=True)
class GmshElement:
    """One MSH2 element; tags remain available for diagnostics."""

    element_id: int
    element_type: int
    tags: tuple[int, ...]
    nodes: tuple[int, ...]


@dataclass(frozen=True)
class GmshMesh:
    """Validated MSH2 nodes and elements in the file's millimetre coordinates."""

    nodes: dict[int, tuple[float, float, float]]
    elements: tuple[GmshElement, ...]
    physical_groups: dict[str, tuple[int, ...]] = field(default_factory=dict)

    @property
    def solid_elements(self) -> tuple[GmshElement, ...]:
        return tuple(
            element for element in self.elements if element.element_type in _TETRAHEDRA
        )

    def bounding_box(
        self, node_ids: tuple[int, ...] | None = None
    ) -> dict[str, list[float]]:
        ids = node_ids if node_ids is not None else tuple(self.nodes.keys())
        if not ids:
            return {"x": [0.0, 0.0], "y": [0.0, 0.0], "z": [0.0, 0.0]}
        xs = [self.nodes[nid][0] for nid in ids]
        ys = [self.nodes[nid][1] for nid in ids]
        zs = [self.nodes[nid][2] for nid in ids]
        return {
            "x": [round(min(xs), 4), round(max(xs), 4)],
            "y": [round(min(ys), 4), round(max(ys), 4)],
            "z": [round(min(zs), 4), round(max(zs), 4)],
        }

    def centroid(self, node_ids: tuple[int, ...]) -> list[float]:
        if not node_ids:
            return [0.0, 0.0, 0.0]
        n = float(len(node_ids))
        cx = sum(self.nodes[nid][0] for nid in node_ids) / n
        cy = sum(self.nodes[nid][1] for nid in node_ids) / n
        cz = sum(self.nodes[nid][2] for nid in node_ids) / n
        return [round(cx, 4), round(cy, 4), round(cz, 4)]

    def connected_components(self) -> list[set[int]]:
        """Return node sets for each disconnected solid component via element adjacency."""
        adj: dict[int, set[int]] = {}
        for el in self.solid_elements:
            corners = el.nodes[:4]
            for u in corners:
                nbrs = adj.setdefault(u, set())
                for v in corners:
                    if v != u:
                        nbrs.add(v)
        visited: set[int] = set()
        components: list[set[int]] = []
        for start in adj:
            if start in visited:
                continue
            comp: set[int] = set()
            queue: deque[int] = deque([start])
            visited.add(start)
            while queue:
                cur = queue.popleft()
                comp.add(cur)
                for nxt in adj.get(cur, ()):
                    if nxt not in visited:
                        visited.add(nxt)
                        queue.append(nxt)
            components.append(comp)
        return components


@dataclass(frozen=True)
class NodalConstraint:
    node_set: str
    dofs: tuple[int, ...]
    value: float = 0.0
    label: str | None = None


@dataclass(frozen=True)
class NodalLoad:
    node_set: str
    dof: int
    total_force_n: float
    node_ids: tuple[int, ...]
    label: str | None = None

    @property
    def per_node_force_n(self) -> float:
        return self.total_force_n / len(self.node_ids)


@dataclass(frozen=True)
class StaticCase:
    """Resolved selectors, constraints, equally divided nodal loads, and optional gravity."""

    node_sets: dict[str, tuple[int, ...]]
    constraints: tuple[NodalConstraint, ...]
    loads: tuple[NodalLoad, ...]
    gravity_mm_s2: tuple[float, float, float] | None = None

    def metadata(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "node_sets": {
                name: {"node_count": len(nodes)}
                for name, nodes in sorted(self.node_sets.items())
            },
            "constraints": [
                {
                    "node_set": constraint.node_set,
                    "dofs": list(constraint.dofs),
                    "value": constraint.value,
                    **({"label": constraint.label} if constraint.label else {}),
                }
                for constraint in self.constraints
            ],
            "loads": [
                {
                    "node_set": load.node_set,
                    "dof": load.dof,
                    "selected_node_count": len(load.node_ids),
                    "total_force_n": load.total_force_n,
                    "per_node_force_n": load.per_node_force_n,
                    "applied_force_total_n": load.per_node_force_n * len(load.node_ids),
                    **({"label": load.label} if load.label else {}),
                }
                for load in self.loads
            ],
        }
        if self.gravity_mm_s2 is not None:
            out["gravity_m_s2"] = [round(v / 1000.0, 6) for v in self.gravity_mm_s2]
        return out


def _integer(value: Any, label: str) -> int:
    if isinstance(value, bool):
        raise AdapterError(f"{label} must be an integer")
    try:
        result = int(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise AdapterError(f"{label} must be an integer") from exc
    if isinstance(value, float) and not value.is_integer():
        raise AdapterError(f"{label} must be an integer")
    if isinstance(value, str) and str(result) != value.strip():
        raise AdapterError(f"{label} must be an integer")
    return result


def _finite_float(value: Any, label: str) -> float:
    if isinstance(value, bool):
        raise AdapterError(f"{label} must be a finite number")
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise AdapterError(f"{label} must be a finite number") from exc
    if not math.isfinite(result):
        raise AdapterError(f"{label} must be a finite number")
    return result


def _quantity(value: Any, unit: str, label: str) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return _finite_float(value, label)
    try:
        result = float(as_quantity(value).to(unit).magnitude)
    except (TypeError, ValueError, OverflowError, pint.errors.PintError) as exc:
        raise AdapterError(f"{label} must be a quantity convertible to {unit}") from exc
    if not math.isfinite(result):
        raise AdapterError(f"{label} must be finite")
    return result


def _rows(body: list[str]) -> list[str]:
    return [line.strip() for line in body if line.strip()]


def parse_gmsh_msh2_ascii(msh_text: str) -> GmshMesh:
    """Parse and validate Gmsh MSH2 ASCII without requiring meshio.

    Four- and ten-node tetrahedra are retained as C3D4/C3D10 solids. Common
    lower-dimensional boundary cells are accepted and ignored for solid meshing,
    while their physical-group tags are preserved for semantic node-set selection.
    """

    lines = msh_text.splitlines()
    first = next((line.strip() for line in lines if line.strip()), "")
    if first != "$MeshFormat":
        raise AdapterError("Gmsh mesh must start with an MSH2 $MeshFormat section")

    format_valid = False
    nodes: dict[int, tuple[float, float, float]] | None = None
    elements: list[GmshElement] | None = None
    physical_tag_names: dict[int, str] = {}
    seen: set[str] = set()
    index = 0
    while index < len(lines):
        marker = lines[index].strip()
        if not marker:
            index += 1
            continue
        if not marker.startswith("$") or marker.startswith("$End"):
            raise AdapterError(f"Invalid Gmsh MSH section marker: {marker!r}")
        section = marker[1:]
        end_marker = f"$End{section}"
        index += 1
        start = index
        while index < len(lines) and lines[index].strip() != end_marker:
            index += 1
        if index >= len(lines):
            raise AdapterError(f"Unterminated Gmsh MSH section: {section}")
        body = lines[start:index]
        index += 1
        if section == "PhysicalNames":
            rows = _rows(body)
            if rows:
                for row in rows[1:]:
                    parts = row.split(None, 2)
                    if len(parts) == 3:
                        try:
                            phys_tag = int(parts[1])
                            phys_name = parts[2].strip().strip('"').strip("'")
                            if phys_name:
                                physical_tag_names[phys_tag] = phys_name
                        except ValueError:
                            pass
            continue
        if section not in {"MeshFormat", "Nodes", "Elements"}:
            continue
        if section in seen:
            raise AdapterError(f"Duplicate Gmsh MSH section: {section}")
        seen.add(section)
        rows = _rows(body)

        if section == "MeshFormat":
            if len(rows) != 1:
                raise AdapterError("Invalid Gmsh MSH MeshFormat header")
            fields = rows[0].split()
            if len(fields) != 3:
                raise AdapterError("Invalid Gmsh MSH MeshFormat header")
            version, file_type, data_size = fields
            if version.split(".", 1)[0] != "2" or file_type != "0" or data_size != "8":
                raise AdapterError(
                    "CalculiX mesh_artifact requires Gmsh MSH2 ASCII with 8-byte data"
                )
            format_valid = True
            continue

        if not rows:
            raise AdapterError(f"Empty Gmsh MSH {section} section")
        declared_count = _integer(rows[0], f"MSH {section} count")
        records = rows[1:]
        if declared_count < 0 or len(records) != declared_count:
            raise AdapterError(f"MSH {section} count does not match its records")

        if section == "Nodes":
            parsed_nodes: dict[int, tuple[float, float, float]] = {}
            for row in records:
                fields = row.split()
                if len(fields) != 4:
                    raise AdapterError("Invalid MSH2 node record")
                node_id = _integer(fields[0], "MSH node ID")
                if node_id <= 0 or node_id in parsed_nodes:
                    raise AdapterError(f"Invalid or duplicate MSH node ID: {node_id}")
                parsed_nodes[node_id] = (
                    _finite_float(fields[1], "MSH node x coordinate"),
                    _finite_float(fields[2], "MSH node y coordinate"),
                    _finite_float(fields[3], "MSH node z coordinate"),
                )
            nodes = parsed_nodes
            continue

        parsed_elements: list[GmshElement] = []
        element_ids: set[int] = set()
        for row in records:
            fields = row.split()
            if len(fields) < 3:
                raise AdapterError("Invalid MSH2 element record")
            element_id = _integer(fields[0], "MSH element ID")
            element_type = _integer(fields[1], "MSH element type")
            tag_count = _integer(fields[2], "MSH element tag count")
            if element_id <= 0 or element_id in element_ids or tag_count < 0:
                raise AdapterError(f"Invalid or duplicate MSH element ID: {element_id}")
            if element_type in _TETRAHEDRA:
                expected_nodes = _TETRAHEDRA[element_type][1]
            elif element_type in _LOWER_DIMENSIONAL:
                expected_nodes = _LOWER_DIMENSIONAL[element_type]
            else:
                raise AdapterError(
                    f"Unsupported Gmsh element type {element_type}; "
                    "only C3D4/C3D10 solids and common boundary cells are accepted"
                )
            expected_fields = 3 + tag_count + expected_nodes
            if len(fields) != expected_fields:
                raise AdapterError(
                    f"MSH element {element_id} has invalid tag/connectivity count"
                )
            tags = tuple(
                _integer(value, "MSH element tag")
                for value in fields[3 : 3 + tag_count]
            )
            connectivity = tuple(
                _integer(value, "MSH element node ID")
                for value in fields[3 + tag_count :]
            )
            parsed_elements.append(
                GmshElement(element_id, element_type, tags, connectivity)
            )
            element_ids.add(element_id)
        elements = parsed_elements

    if not format_valid or nodes is None or elements is None:
        raise AdapterError(
            "Gmsh MSH2 requires MeshFormat, Nodes, and Elements sections"
        )
    if not nodes:
        raise AdapterError("Gmsh mesh contains no nodes")
    for element in elements:
        missing = [node_id for node_id in element.nodes if node_id not in nodes]
        if missing:
            raise AdapterError(
                f"MSH element {element.element_id} references missing nodes: {missing}"
            )
    phys_group_nodes: dict[str, set[int]] = {}
    if physical_tag_names:
        for element in elements:
            if element.tags:
                phys_name = physical_tag_names.get(element.tags[0])
                if phys_name:
                    phys_group_nodes.setdefault(phys_name, set()).update(element.nodes)
    mesh = GmshMesh(
        nodes=nodes,
        elements=tuple(elements),
        physical_groups={
            name: tuple(sorted(nids)) for name, nids in phys_group_nodes.items()
        },
    )
    if not mesh.solid_elements:
        raise AdapterError("Gmsh mesh contains no C3D4/C3D10 tetrahedral solids")
    return mesh


def _validated_set_name(name: Any) -> str:
    if not isinstance(name, str) or not _NODE_SET_NAME.fullmatch(name):
        raise AdapterError(
            "CalculiX node-set names must match [A-Za-z_][A-Za-z0-9_]{0,79}"
        )
    if name in {"NALL", "EALL"}:
        raise AdapterError(f"CalculiX node-set name {name!r} is reserved")
    return name


def _validated_node_ids(mesh: GmshMesh, value: Any, name: str) -> tuple[int, ...]:
    if not isinstance(value, (list, tuple)) or not value:
        raise AdapterError(f"CalculiX node set {name!r} must be a non-empty list")
    result: list[int] = []
    for raw_id in value:
        node_id = _integer(raw_id, f"Node ID in set {name!r}")
        if node_id not in mesh.nodes:
            raise AdapterError(f"Node set {name!r} references unknown node {node_id}")
        if node_id in result:
            raise AdapterError(f"Node set {name!r} contains duplicate node {node_id}")
        result.append(node_id)
    return tuple(result)


def parse_explicit_node_sets(
    mesh: GmshMesh, raw_sets: Any
) -> dict[str, tuple[int, ...]]:
    """Validate project-declared ``node_sets: {name: [node_id, ...]}``."""

    if raw_sets is None:
        return {}
    if not isinstance(raw_sets, Mapping):
        raise AdapterError("CalculiX node_sets must be an object of node-ID lists")
    result: dict[str, tuple[int, ...]] = {}
    for raw_name, value in raw_sets.items():
        name = _validated_set_name(raw_name)
        result[name] = _validated_node_ids(mesh, value, name)
    return result


def _parse_range_mm(raw_range: Any, label: str) -> tuple[float, float]:
    if not isinstance(raw_range, (list, tuple)) or len(raw_range) != 2:
        raise AdapterError(f"{label} must be a [min, max] pair")
    lo = _quantity(raw_range[0], "mm", f"{label}[0]")
    hi = _quantity(raw_range[1], "mm", f"{label}[1]")
    if hi < lo:
        raise AdapterError(f"{label} max must be >= min")
    return lo, hi


def _parse_point3_mm(raw_pt: Any, label: str) -> tuple[float, float, float]:
    if not isinstance(raw_pt, (list, tuple)) or len(raw_pt) != 3:
        raise AdapterError(f"{label} must be a 3-element [x, y, z] list")
    return (
        _quantity(raw_pt[0], "mm", f"{label}[0]"),
        _quantity(raw_pt[1], "mm", f"{label}[1]"),
        _quantity(raw_pt[2], "mm", f"{label}[2]"),
    )


def _selector_nodes(mesh: GmshMesh, name: str, raw_selector: Any) -> tuple[int, ...]:
    if not isinstance(raw_selector, Mapping):
        raise AdapterError(f"Static selector {name!r} must be an object")

    sel_type = str(raw_selector.get("type", "")).lower().strip()
    if not sel_type:
        if "axis" in raw_selector and "at" in raw_selector:
            sel_type = "plane"
        elif any(k in raw_selector for k in ("x", "y", "z", "x_range", "y_range", "z_range")):
            sel_type = "box"
        elif "radius" in raw_selector and "center" in raw_selector:
            sel_type = "cylinder" if "axis" in raw_selector else "sphere"
        elif "physical_group" in raw_selector:
            sel_type = "physical_group"
        else:
            raise AdapterError(
                f"Static selector {name!r} must specify a plane (axis/at/tolerance), "
                "box (type='box', x/y/z), sphere (type='sphere', center/radius), "
                "cylinder (type='cylinder', center/axis/radius), or physical_group"
            )

    selected: tuple[int, ...]
    if sel_type == "plane":
        allowed = {"type", "axis", "at", "tolerance", "x", "y", "z", "x_range", "y_range", "z_range"}
        unknown = set(raw_selector) - allowed
        if unknown or not {"axis", "at", "tolerance"}.issubset(raw_selector):
            raise AdapterError(
                f"Static selector {name!r} requires axis, at, and tolerance (optional clipping x/y/z)"
            )
        axis = raw_selector["axis"]
        if not isinstance(axis, str) or axis.lower() not in {"x", "y", "z"}:
            raise AdapterError(f"Static selector {name!r} axis must be x, y, or z")
        axis_index = {"x": 0, "y": 1, "z": 2}[axis.lower()]
        at_mm = _quantity(raw_selector["at"], "mm", f"Selector {name!r} at")
        tolerance_mm = _quantity(
            raw_selector["tolerance"], "mm", f"Selector {name!r} tolerance"
        )
        if tolerance_mm < 0:
            raise AdapterError(f"Static selector {name!r} tolerance must not be negative")
        clip_ranges: dict[int, tuple[float, float]] = {}
        for idx, keys in ((0, ("x", "x_range")), (1, ("y", "y_range")), (2, ("z", "z_range"))):
            for k in keys:
                if k in raw_selector and raw_selector[k] is not None:
                    clip_ranges[idx] = _parse_range_mm(raw_selector[k], f"Selector {name!r} {k}")
        selected = tuple(
            node_id
            for node_id, coords in sorted(mesh.nodes.items())
            if abs(coords[axis_index] - at_mm) <= tolerance_mm
            and all(lo <= coords[idx] <= hi for idx, (lo, hi) in clip_ranges.items())
        )
    elif sel_type == "box":
        ranges: dict[int, tuple[float, float]] = {}
        for idx, keys in ((0, ("x", "x_range")), (1, ("y", "y_range")), (2, ("z", "z_range"))):
            for k in keys:
                if k in raw_selector and raw_selector[k] is not None:
                    ranges[idx] = _parse_range_mm(raw_selector[k], f"Selector {name!r} {k}")
        if not ranges:
            raise AdapterError(f"Box selector {name!r} requires at least one of x, y, z ranges")
        selected = tuple(
            node_id
            for node_id, coords in sorted(mesh.nodes.items())
            if all(lo <= coords[idx] <= hi for idx, (lo, hi) in ranges.items())
        )
    elif sel_type == "sphere":
        cx, cy, cz = _parse_point3_mm(raw_selector.get("center"), f"Sphere selector {name!r} center")
        radius = _quantity(raw_selector.get("radius"), "mm", f"Sphere selector {name!r} radius")
        if radius < 0:
            raise AdapterError(f"Sphere selector {name!r} radius must not be negative")
        r2 = radius * radius
        selected = tuple(
            node_id
            for node_id, (x, y, z) in sorted(mesh.nodes.items())
            if (x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2 <= r2
        )
    elif sel_type == "cylinder":
        cx, cy, cz = _parse_point3_mm(raw_selector.get("center"), f"Cylinder selector {name!r} center")
        axis = raw_selector.get("axis")
        if not isinstance(axis, str) or axis.lower() not in {"x", "y", "z"}:
            raise AdapterError(f"Cylinder selector {name!r} axis must be x, y, or z")
        axis_idx = {"x": 0, "y": 1, "z": 2}[axis.lower()]
        other = [i for i in (0, 1, 2) if i != axis_idx]
        radius = _quantity(raw_selector.get("radius"), "mm", f"Cylinder selector {name!r} radius")
        if radius < 0:
            raise AdapterError(f"Cylinder selector {name!r} radius must not be negative")
        r2 = radius * radius
        h_range = (
            _parse_range_mm(raw_selector["height"], f"Cylinder selector {name!r} height")
            if raw_selector.get("height") is not None
            else None
        )
        center = (cx, cy, cz)
        selected = tuple(
            node_id
            for node_id, coords in sorted(mesh.nodes.items())
            if (coords[other[0]] - center[other[0]]) ** 2
            + (coords[other[1]] - center[other[1]]) ** 2
            <= r2
            and (h_range is None or h_range[0] <= coords[axis_idx] <= h_range[1])
        )
    elif sel_type == "physical_group":
        group_name = str(raw_selector.get("name") or raw_selector.get("physical_group") or "").strip()
        if not group_name:
            raise AdapterError(f"Physical group selector {name!r} requires a group name")
        if group_name not in mesh.physical_groups:
            available = sorted(mesh.physical_groups.keys())
            raise AdapterError(
                f"Physical group {group_name!r} not found in mesh; available: {available}"
            )
        selected = mesh.physical_groups[group_name]
    else:
        raise AdapterError(
            f"Unsupported selector type {sel_type!r} for {name!r}; "
            "expected plane, box, sphere, cylinder, or physical_group"
        )

    if not selected:
        bbox = mesh.bounding_box()
        raise AdapterError(
            f"Static selector {name!r} selected no nodes (mesh bbox mm: x={bbox['x']}, y={bbox['y']}, z={bbox['z']})"
        )
    return selected


def _parse_gravity_mm_s2(raw_gravity: Any) -> tuple[float, float, float] | None:
    if raw_gravity is None or raw_gravity is False:
        return None
    if raw_gravity is True:
        return (0.0, 0.0, -_STANDARD_GRAVITY_M_S2 * 1000.0)
    if isinstance(raw_gravity, (list, tuple)) and len(raw_gravity) == 3:
        return (
            _finite_float(raw_gravity[0], "gravity[0]") * 1000.0,
            _finite_float(raw_gravity[1], "gravity[1]") * 1000.0,
            _finite_float(raw_gravity[2], "gravity[2]") * 1000.0,
        )
    raise AdapterError("static_case.gravity must be true, false, or [gx, gy, gz] in m/s^2")


def build_static_case(
    mesh: GmshMesh,
    raw_case: Any,
    explicit_node_sets: dict[str, tuple[int, ...]],
) -> StaticCase:
    """Resolve geometric/planar/physical-group selectors and fail closed on incomplete physics."""

    if not isinstance(raw_case, Mapping):
        raise AdapterError("static_case must be an object")
    required_keys = {"node_sets", "constraints", "loads"}
    allowed_keys = {"node_sets", "constraints", "loads", "gravity"}
    if not required_keys.issubset(raw_case) or (set(raw_case) - allowed_keys):
        raise AdapterError(
            "static_case requires node_sets, constraints, and loads (optional gravity)"
        )
    raw_selectors = raw_case["node_sets"]
    if not isinstance(raw_selectors, Mapping):
        raise AdapterError(
            "static_case.node_sets must be an object of selectors"
        )
    node_sets = dict(explicit_node_sets)
    for raw_name, selector in raw_selectors.items():
        name = _validated_set_name(raw_name)
        if name in node_sets:
            raise AdapterError(f"Duplicate CalculiX node set: {name}")
        node_sets[name] = _selector_nodes(mesh, name, selector)

    raw_constraints = raw_case["constraints"]
    if not isinstance(raw_constraints, (list, tuple)) or not raw_constraints:
        raise AdapterError("static_case.constraints must be a non-empty list")
    constraints: list[NodalConstraint] = []
    for raw_constraint in raw_constraints:
        if not isinstance(raw_constraint, Mapping) or not {
            "node_set",
            "dofs",
        }.issubset(raw_constraint):
            raise AdapterError("Each static constraint requires node_set and dofs")
        if set(raw_constraint) - {"node_set", "dofs", "value", "label"}:
            raise AdapterError(
                "Static constraint accepts only node_set, dofs, value, and label"
            )
        node_set = raw_constraint["node_set"]
        if not isinstance(node_set, str) or node_set not in node_sets:
            raise AdapterError(f"Static constraint references unknown set {node_set!r}")
        raw_dofs = raw_constraint["dofs"]
        if not isinstance(raw_dofs, (list, tuple)) or not raw_dofs:
            raise AdapterError("Static constraint dofs must be a non-empty list")
        dofs = tuple(_integer(dof, "Static constraint DOF") for dof in raw_dofs)
        if any(dof not in range(1, 7) for dof in dofs) or len(set(dofs)) != len(dofs):
            raise AdapterError(
                "Static constraint DOFs must be unique integers from 1 to 6"
            )
        value = _finite_float(
            raw_constraint.get("value", 0.0), "Static constraint value"
        )
        label = str(raw_constraint["label"]) if raw_constraint.get("label") else None
        constraints.append(NodalConstraint(node_set, dofs, value, label))

    gravity_mm_s2 = _parse_gravity_mm_s2(raw_case.get("gravity"))
    raw_loads = raw_case["loads"]
    if not isinstance(raw_loads, (list, tuple)) or (not raw_loads and gravity_mm_s2 is None):
        raise AdapterError("static_case.loads must be a non-empty list (unless gravity is enabled)")
    loads: list[NodalLoad] = []
    for raw_load in raw_loads:
        if not isinstance(raw_load, Mapping) or "node_set" not in raw_load:
            raise AdapterError("Each static load must be an object with node_set")
        node_set = raw_load["node_set"]
        if not isinstance(node_set, str) or node_set not in node_sets:
            raise AdapterError(f"Static load references unknown set {node_set!r}")
        selected = node_sets[node_set]
        if not selected:
            raise AdapterError(f"Static load set {node_set!r} is empty")
        label = str(raw_load["label"]) if raw_load.get("label") else None

        if "force" in raw_load:
            vec = raw_load["force"]
            if not isinstance(vec, (list, tuple)) or len(vec) != 3:
                raise AdapterError(f"Static load force on {node_set!r} must be [fx, fy, fz] in N")
            added = False
            for dof_idx, comp in enumerate(vec, start=1):
                val_n = _quantity(comp, "N", f"Static load force[{dof_idx - 1}] on {node_set!r}")
                if abs(val_n) > 0.0:
                    loads.append(NodalLoad(node_set, dof_idx, val_n, selected, label))
                    added = True
            if not added:
                raise AdapterError(f"Static load force vector on {node_set!r} must be non-zero")
        elif "mass_kg" in raw_load:
            mass_kg = _finite_float(raw_load["mass_kg"], f"Static load mass_kg on {node_set!r}")
            direction = raw_load.get("direction", [0.0, 0.0, -1.0])
            if not isinstance(direction, (list, tuple)) or len(direction) != 3:
                raise AdapterError(f"Static load direction on {node_set!r} must be [dx, dy, dz]")
            dx, dy, dz = (_finite_float(c, "direction") for c in direction)
            norm = math.sqrt(dx * dx + dy * dy + dz * dz)
            if norm <= 0.0:
                raise AdapterError(f"Static load direction on {node_set!r} must be non-zero")
            total_n = mass_kg * _STANDARD_GRAVITY_M_S2
            for dof_idx, comp in enumerate((dx / norm, dy / norm, dz / norm), start=1):
                val_n = total_n * comp
                if abs(val_n) > 1e-12:
                    loads.append(NodalLoad(node_set, dof_idx, val_n, selected, label or f"{mass_kg:g} kg"))
        else:
            if not {"dof", "total_force"}.issubset(raw_load) or (
                set(raw_load) - {"node_set", "dof", "total_force", "label"}
            ):
                raise AdapterError(
                    "Each static load requires node_set + (dof & total_force | force | mass_kg)"
                )
            dof = _integer(raw_load["dof"], "Static load DOF")
            if dof not in (1, 2, 3):
                raise AdapterError(
                    "Static total_force loads support translational DOFs 1 to 3"
                )
            total_force_n = _quantity(
                raw_load["total_force"], "N", f"Static load on {node_set!r}"
            )
            loads.append(NodalLoad(node_set, dof, total_force_n, selected, label))

    return StaticCase(node_sets, tuple(constraints), tuple(loads), gravity_mm_s2)


def preflight_static_case(mesh: GmshMesh, case: StaticCase) -> dict[str, Any]:
    """Validate mesh connectivity, boundary conditions, and DOF rank before calling ccx."""
    errors: list[str] = []
    warnings: list[str] = []
    components = mesh.connected_components()
    constrained_nodes: set[int] = set()
    constrained_dofs: set[int] = set()
    for c in case.constraints:
        constrained_nodes.update(case.node_sets.get(c.node_set, ()))
        constrained_dofs.update(c.dofs)

    if len(components) > 1:
        unconstrained_comps = sum(1 for comp in components if not (comp & constrained_nodes))
        if unconstrained_comps > 0:
            errors.append(
                f"Mesh has {len(components)} disconnected solid components ({unconstrained_comps} unconstrained); "
                "boolean-union touching parts into one solid or constrain every component to avoid singular stiffness matrices."
            )
        else:
            warnings.append(
                f"Mesh has {len(components)} disconnected solid components (all have constraints, but no contact/tie between them)."
            )

    missing_trans = [d for d in (1, 2, 3) if d not in constrained_dofs]
    if missing_trans:
        errors.append(
            f"Translational DOFs {missing_trans} are unconstrained; rigid-body motion will cause solver failure."
        )
    if len(constrained_nodes) < 3:
        warnings.append(
            f"Only {len(constrained_nodes)} constrained node(s); fewer than 3 non-collinear nodes may allow rigid-body rotation."
        )

    set_summaries: dict[str, Any] = {}
    for name, nids in sorted(case.node_sets.items()):
        set_summaries[name] = {
            "node_count": len(nids),
            "centroid_mm": mesh.centroid(nids),
            "bbox_mm": mesh.bounding_box(nids),
        }

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "node_count": len(mesh.nodes),
        "solid_element_count": len(mesh.solid_elements),
        "connected_components": len(components),
        "mesh_bbox_mm": mesh.bounding_box(),
        "node_sets": set_summaries,
    }


def extract_boundary_surface(
    mesh: GmshMesh,
) -> tuple[list[int], list[float], list[int]]:
    """Extract outward-oriented exterior surface triangles from 3D tetrahedral elements.

    Returns (surface_node_ids, vertices_mm_flat, triangles_flat) where triangles index
    into surface_node_ids (0..N-1).
    """
    face_counts: dict[tuple[int, int, int], tuple[tuple[int, int, int], int]] = {}
    tet_face_defs = (
        (0, 1, 2, 3),
        (0, 1, 3, 2),
        (0, 2, 3, 1),
        (1, 2, 3, 0),
    )
    multi_faces: set[tuple[int, int, int]] = set()
    for el in mesh.solid_elements:
        c = el.nodes[:4]
        for i0, i1, i2, opp in tet_face_defs:
            a, b, d = c[i0], c[i1], c[i2]
            key = tuple(sorted((a, b, d)))
            if key in multi_faces:
                continue
            if key in face_counts:
                del face_counts[key]
                multi_faces.add(key)
            else:
                face_counts[key] = ((a, b, d), c[opp])

    surface_node_map: dict[int, int] = {}
    surface_node_ids: list[int] = []
    vertices_mm: list[float] = []
    triangles: list[int] = []

    def _get_idx(nid: int) -> int:
        idx = surface_node_map.get(nid)
        if idx is None:
            idx = len(surface_node_ids)
            surface_node_map[nid] = idx
            surface_node_ids.append(nid)
            x, y, z = mesh.nodes[nid]
            vertices_mm.extend((round(x, 4), round(y, 4), round(z, 4)))
        return idx

    for (a, b, d), opp in face_counts.values():
        pa = mesh.nodes[a]
        pb = mesh.nodes[b]
        pd = mesh.nodes[d]
        po = mesh.nodes[opp]
        abx, aby, abz = pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]
        adx, ady, adz = pd[0] - pa[0], pd[1] - pa[1], pd[2] - pa[2]
        nx = aby * adz - abz * ady
        ny = abz * adx - abx * adz
        nz = abx * ady - aby * adx
        aox, aoy, aoz = po[0] - pa[0], po[1] - pa[1], po[2] - pa[2]
        ia, ib, id_ = _get_idx(a), _get_idx(b), _get_idx(d)
        if nx * aox + ny * aoy + nz * aoz > 0.0:
            triangles.extend((ia, id_, ib))
        else:
            triangles.extend((ia, ib, id_))

    return surface_node_ids, vertices_mm, triangles


def render_calculix_include(
    mesh: GmshMesh, node_sets: Mapping[str, tuple[int, ...]]
) -> str:
    """Render NALL/EALL, C3D4/C3D10 solids, and explicit CalculiX node sets."""

    lines = ["*NODE, NSET=NALL"]
    for node_id, coordinates in sorted(mesh.nodes.items()):
        x, y, z = coordinates
        lines.append(f"{node_id}, {x:.17g}, {y:.17g}, {z:.17g}")
    for gmsh_type in sorted({element.element_type for element in mesh.solid_elements}):
        calculix_type = _TETRAHEDRA[gmsh_type][0]
        lines.append(f"*ELEMENT, TYPE={calculix_type}, ELSET=EALL")
        for element in mesh.solid_elements:
            if element.element_type == gmsh_type:
                connectivity = element.nodes
                if element.element_type == 11:
                    connectivity = tuple(
                        element.nodes[index] for index in _C3D10_NODE_ORDER
                    )
                lines.append(
                    ", ".join(
                        str(value) for value in (element.element_id, *connectivity)
                    )
                )
    for name, raw_nodes in sorted(node_sets.items()):
        validated_name = _validated_set_name(name)
        nodes = _validated_node_ids(mesh, list(raw_nodes), validated_name)
        lines.append(f"*NSET, NSET={validated_name}")
        for start in range(0, len(nodes), 8):
            lines.append(
                ", ".join(str(node_id) for node_id in nodes[start : start + 8])
            )
    return "\n".join(lines) + "\n"


def static_case_lines(case: StaticCase) -> list[str]:
    """Render constraints, per-node shares of each declared total load, and optional gravity."""

    lines = ["*BOUNDARY"]
    for constraint in case.constraints:
        for dof in constraint.dofs:
            lines.append(
                f"{constraint.node_set}, {dof}, {dof}, {constraint.value:.17g}"
            )
    if case.loads:
        lines.append("*CLOAD")
        for load in case.loads:
            nodal_force = load.per_node_force_n
            for node_id in load.node_ids:
                lines.append(f"{node_id}, {load.dof}, {nodal_force:.17g}")
    if case.gravity_mm_s2 is not None:
        gx, gy, gz = case.gravity_mm_s2
        mag = math.sqrt(gx * gx + gy * gy + gz * gz)
        if mag > 0.0:
            lines.append("*DLOAD")
            lines.append(
                f"EALL, GRAV, {mag:.17g}, {gx / mag:.17g}, {gy / mag:.17g}, {gz / mag:.17g}"
            )
    return lines


def sanitize_calculix_inp_mesh(inp_text: str) -> tuple[str, dict[str, int]]:
    """Strip 1D/2D boundary *ELEMENT blocks (e.g. T3D2/CPS3) from Gmsh .inp exports.

    Preserves all 3D solid C3D* element blocks, *NODE, sets, sections, and comments.
    Returns (sanitized_text, stripped_element_counts_by_type).
    """

    kept_lines: list[str] = []
    stripped: dict[str, int] = {}
    dropping_type: str | None = None

    for raw_line in inp_text.splitlines():
        trimmed = raw_line.strip()
        if trimmed.startswith("**"):
            if dropping_type is None:
                kept_lines.append(raw_line)
            continue
        if trimmed.startswith("*"):
            upper = trimmed.upper()
            if upper.startswith("*ELEMENT"):
                match = _ELEMENT_TYPE_RE.search(trimmed)
                elem_type = match.group(1).upper() if match else ""
                if elem_type and not _SOLID_CALCULIX_TYPES.fullmatch(elem_type):
                    dropping_type = elem_type
                    stripped.setdefault(elem_type, 0)
                    continue
            dropping_type = None
            kept_lines.append(raw_line)
            continue
        if dropping_type is not None:
            if trimmed:
                stripped[dropping_type] = stripped.get(dropping_type, 0) + 1
            continue
        kept_lines.append(raw_line)

    sanitized = "\n".join(kept_lines)
    if inp_text.endswith("\n") or sanitized:
        sanitized += "\n"
    return sanitized, stripped


@overload
def convert_c3d10_to_c3d4(mesh: GmshMesh) -> GmshMesh: ...


@overload
def convert_c3d10_to_c3d4(
    mesh: GmshMesh,
    node_sets: Mapping[str, Sequence[int]],
) -> tuple[GmshMesh, dict[str, tuple[int, ...]]]: ...


def convert_c3d10_to_c3d4(
    mesh: GmshMesh,
    node_sets: Mapping[str, Sequence[int]] | None = None,
) -> GmshMesh | tuple[GmshMesh, dict[str, tuple[int, ...]]]:
    """Downgrade 2nd-order C3D10 tetrahedra to 1st-order C3D4, drop midside nodes,
    and contiguously renumber all remaining corner node IDs from 1..N."""

    raw_converted: list[tuple[int, int, tuple[int, ...], tuple[int, ...]]] = []
    referenced_nodes: set[int] = set()
    for element in mesh.solid_elements:
        if element.element_type == 11:
            corners = element.nodes[:4]
            raw_converted.append((element.element_id, 4, element.tags, corners))
            referenced_nodes.update(corners)
        else:
            raw_converted.append(
                (element.element_id, element.element_type, element.tags, element.nodes)
            )
            referenced_nodes.update(element.nodes)

    sorted_old_ids = sorted(nid for nid in referenced_nodes if nid in mesh.nodes)
    if not raw_converted or not sorted_old_ids:
        raise AdapterError("C3D10 to C3D4 fallback produced an empty mesh")

    id_map = {old_id: new_id for new_id, old_id in enumerate(sorted_old_ids, start=1)}
    compacted_nodes = {
        id_map[old_id]: mesh.nodes[old_id] for old_id in sorted_old_ids
    }
    converted = tuple(
        GmshElement(
            element_id,
            el_type,
            tags,
            tuple(id_map[nid] for nid in el_nodes),
        )
        for element_id, el_type, tags, el_nodes in raw_converted
    )
    remapped_groups = {
        name: tuple(dict.fromkeys(id_map[nid] for nid in nids if nid in id_map))
        for name, nids in mesh.physical_groups.items()
    }
    compacted_mesh = GmshMesh(
        nodes=compacted_nodes,
        elements=converted,
        physical_groups={k: v for k, v in remapped_groups.items() if v},
    )
    if node_sets is None:
        return compacted_mesh

    remapped_sets: dict[str, tuple[int, ...]] = {}
    for name, raw_ids in node_sets.items():
        mapped = tuple(dict.fromkeys(id_map[nid] for nid in raw_ids if nid in id_map))
        if mapped:
            remapped_sets[name] = mapped
    return compacted_mesh, remapped_sets


def _matches_part_filter(entity_name: str, parts: Sequence[str]) -> bool:
    """Return True if a Gmsh/STEP volume entity name matches any requested part name."""
    cleaned = entity_name.strip()
    if not cleaned:
        return False
    lowered = cleaned.lower()
    leaf = cleaned.rsplit("/", 1)[-1].strip().lower()
    for raw_part in parts:
        token = str(raw_part).strip().lower()
        if not token:
            continue
        if lowered == token or leaf == token or token in lowered:
            return True
    return False


def prepare_gmsh_occ_solids(
    gmsh_mod: Any,
    step_path: str | Path,
    *,
    parts: list[str] | None = None,
    union_solids: bool = True,
) -> list[tuple[int, int]]:
    """Import a STEP file into Gmsh OpenCASCADE, optionally filter by part names,
    and boolean-fuse multiple 3D volumes into a single watertight solid."""
    imported = list(gmsh_mod.model.occ.importShapes(str(step_path)))
    gmsh_mod.model.occ.synchronize()
    volumes: list[tuple[int, int]] = list(gmsh_mod.model.getEntities(3))
    if not volumes:
        volumes = [(dim, tag) for dim, tag in imported if dim == 3]

    normalized_parts = (
        [str(p).strip() for p in parts if str(p).strip()]
        if parts is not None
        else None
    )
    if normalized_parts:
        selected: list[tuple[int, int]] = []
        unselected: list[tuple[int, int]] = []
        available_names: list[str] = []
        for dim, tag in volumes:
            name = str(gmsh_mod.model.getEntityName(dim, tag) or "").strip()
            if name:
                available_names.append(name)
            if _matches_part_filter(name, normalized_parts):
                selected.append((dim, tag))
            else:
                unselected.append((dim, tag))
        if not selected:
            raise AdapterError(
                f"No STEP volumes matched parts={normalized_parts!r}; "
                f"available volume names: {available_names}"
            )
        if unselected:
            gmsh_mod.model.occ.remove(unselected, recursive=True)
            gmsh_mod.model.occ.synchronize()
        volumes = selected

    if len(volumes) > 1 and (normalized_parts is not None or union_solids):
        fused_out, _ = gmsh_mod.model.occ.fuse(
            [volumes[0]],
            volumes[1:],
            removeObject=True,
            removeTool=True,
        )
        gmsh_mod.model.occ.synchronize()
        post_volumes = list(gmsh_mod.model.getEntities(3))
        volumes = post_volumes or [(dim, tag) for dim, tag in fused_out if dim == 3]

    return volumes


def mesh_step_to_msh2(
    step_path: str | Path,
    output_msh_path: str | Path,
    *,
    mesh_size_mm: float = 15.0,
    min_size_mm: float | None = None,
    max_size_mm: float | None = None,
    element_order: int = 1,
    dimension: int = 3,
    parts: list[str] | None = None,
    union_solids: bool = True,
    gmsh_module: Any | None = None,
) -> dict[str, Any]:
    """Mesh a STEP file (single or multi-solid with optional part filtering & OCC boolean union)
    to Gmsh MSH 2.2 ASCII format."""
    if gmsh_module is None:
        import gmsh as gmsh_module  # type: ignore[no-redef]

    eff_min = float(min_size_mm) if min_size_mm is not None else max(0.5, float(mesh_size_mm) * 0.4)
    eff_max = float(max_size_mm) if max_size_mm is not None else float(mesh_size_mm) * 1.6

    gmsh_module.initialize()
    try:
        gmsh_module.option.setNumber("General.Terminal", 0)
        volumes = prepare_gmsh_occ_solids(
            gmsh_module,
            step_path,
            parts=parts,
            union_solids=union_solids,
        )
        gmsh_module.option.setNumber("Mesh.CharacteristicLengthMin", eff_min)
        gmsh_module.option.setNumber("Mesh.CharacteristicLengthMax", eff_max)
        gmsh_module.option.setNumber("Mesh.ElementOrder", int(element_order))
        gmsh_module.option.setNumber("Mesh.MshFileVersion", 2.2)
        gmsh_module.option.setNumber("Mesh.SaveAll", 0)
        gmsh_module.model.mesh.generate(int(dimension))
        gmsh_module.write(str(output_msh_path))
    finally:
        gmsh_module.finalize()

    return {
        "step_path": str(step_path),
        "msh_path": str(output_msh_path),
        "volume_count": len(volumes),
        "parts": parts,
        "union_solids": union_solids,
        "mesh_size_mm": float(mesh_size_mm),
        "element_order": int(element_order),
    }


def should_fallback_to_c3d4(stdout: str, stderr: str) -> bool:
    """Return True when CalculiX output indicates 2nd-order element Jacobian distortion."""

    combined = f"{stdout}\n{stderr}".lower()
    return any(pattern in combined for pattern in _C3D4_FALLBACK_PATTERNS)
