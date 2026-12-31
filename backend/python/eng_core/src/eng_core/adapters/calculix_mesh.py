"""Direct Gmsh MSH2 ASCII to CalculiX static-case conversion helpers."""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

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

    @property
    def solid_elements(self) -> tuple[GmshElement, ...]:
        return tuple(
            element for element in self.elements if element.element_type in _TETRAHEDRA
        )


@dataclass(frozen=True)
class NodalConstraint:
    node_set: str
    dofs: tuple[int, ...]
    value: float = 0.0


@dataclass(frozen=True)
class NodalLoad:
    node_set: str
    dof: int
    total_force_n: float
    node_ids: tuple[int, ...]

    @property
    def per_node_force_n(self) -> float:
        return self.total_force_n / len(self.node_ids)


@dataclass(frozen=True)
class StaticCase:
    """Resolved selectors, constraints, and equally divided total nodal loads."""

    node_sets: dict[str, tuple[int, ...]]
    constraints: tuple[NodalConstraint, ...]
    loads: tuple[NodalLoad, ...]

    def metadata(self) -> dict[str, Any]:
        return {
            "node_sets": {
                name: {"node_count": len(nodes)}
                for name, nodes in sorted(self.node_sets.items())
            },
            "constraints": [
                {
                    "node_set": constraint.node_set,
                    "dofs": list(constraint.dofs),
                    "value": constraint.value,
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
                }
                for load in self.loads
            ],
        }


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
    lower-dimensional boundary cells are accepted and ignored; every other
    element type fails closed rather than being silently dropped.
    """

    lines = msh_text.splitlines()
    first = next((line.strip() for line in lines if line.strip()), "")
    if first != "$MeshFormat":
        raise AdapterError("Gmsh mesh must start with an MSH2 $MeshFormat section")

    format_valid = False
    nodes: dict[int, tuple[float, float, float]] | None = None
    elements: list[GmshElement] | None = None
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
    mesh = GmshMesh(nodes=nodes, elements=tuple(elements))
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


def _selector_nodes(mesh: GmshMesh, name: str, raw_selector: Any) -> tuple[int, ...]:
    if not isinstance(raw_selector, Mapping) or set(raw_selector) != {
        "axis",
        "at",
        "tolerance",
    }:
        raise AdapterError(
            f"Static selector {name!r} requires exactly axis, at, and tolerance"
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
    selected = tuple(
        node_id
        for node_id, coordinates in sorted(mesh.nodes.items())
        if abs(coordinates[axis_index] - at_mm) <= tolerance_mm
    )
    if not selected:
        raise AdapterError(f"Static selector {name!r} selected no nodes")
    return selected


def build_static_case(
    mesh: GmshMesh,
    raw_case: Any,
    explicit_node_sets: dict[str, tuple[int, ...]],
) -> StaticCase:
    """Resolve planar selectors and fail closed on incomplete static physics."""

    if not isinstance(raw_case, Mapping) or set(raw_case) != {
        "node_sets",
        "constraints",
        "loads",
    }:
        raise AdapterError(
            "static_case requires exactly node_sets, constraints, and loads"
        )
    raw_selectors = raw_case["node_sets"]
    if not isinstance(raw_selectors, Mapping):
        raise AdapterError(
            "static_case.node_sets must be an object of planar selectors"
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
        if set(raw_constraint) - {"node_set", "dofs", "value"}:
            raise AdapterError(
                "Static constraint accepts only node_set, dofs, and value"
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
        constraints.append(NodalConstraint(node_set, dofs, value))

    raw_loads = raw_case["loads"]
    if not isinstance(raw_loads, (list, tuple)) or not raw_loads:
        raise AdapterError("static_case.loads must be a non-empty list")
    loads: list[NodalLoad] = []
    for raw_load in raw_loads:
        if not isinstance(raw_load, Mapping) or set(raw_load) != {
            "node_set",
            "dof",
            "total_force",
        }:
            raise AdapterError(
                "Each static load requires exactly node_set, dof, and total_force"
            )
        node_set = raw_load["node_set"]
        if not isinstance(node_set, str) or node_set not in node_sets:
            raise AdapterError(f"Static load references unknown set {node_set!r}")
        dof = _integer(raw_load["dof"], "Static load DOF")
        if dof not in (1, 2, 3):
            raise AdapterError(
                "Static total_force loads support translational DOFs 1 to 3"
            )
        total_force_n = _quantity(
            raw_load["total_force"], "N", f"Static load on {node_set!r}"
        )
        selected = node_sets[node_set]
        if not selected:
            raise AdapterError(f"Static load set {node_set!r} is empty")
        loads.append(NodalLoad(node_set, dof, total_force_n, selected))

    return StaticCase(node_sets, tuple(constraints), tuple(loads))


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
                    # Gmsh orders the last mid-edges 3-4, 2-4; CalculiX uses 2-4, 3-4.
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
    """Render constraints and per-node shares of each declared total load."""

    lines = ["*BOUNDARY"]
    for constraint in case.constraints:
        for dof in constraint.dofs:
            lines.append(
                f"{constraint.node_set}, {dof}, {dof}, {constraint.value:.17g}"
            )
    lines.append("*CLOAD")
    for load in case.loads:
        nodal_force = load.per_node_force_n
        for node_id in load.node_ids:
            lines.append(f"{node_id}, {load.dof}, {nodal_force:.17g}")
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
    return sanitized, {k: v for k, v in stripped.items() if v > 0}


def convert_c3d10_to_c3d4(mesh: GmshMesh) -> GmshMesh:
    """Convert 2nd-order C3D10 tetrahedra to 1st-order C3D4 and prune orphaned midside nodes."""

    converted: list[GmshElement] = []
    referenced_nodes: set[int] = set()
    for element in mesh.solid_elements:
        if element.element_type == 11:
            corners = element.nodes[:4]
            converted.append(GmshElement(element.element_id, 4, element.tags, corners))
            referenced_nodes.update(corners)
        else:
            converted.append(element)
            referenced_nodes.update(element.nodes)
    pruned_nodes = {
        node_id: coords
        for node_id, coords in mesh.nodes.items()
        if node_id in referenced_nodes
    }
    if not converted or not pruned_nodes:
        raise AdapterError("C3D10 to C3D4 fallback produced an empty mesh")
    return GmshMesh(nodes=pruned_nodes, elements=tuple(converted))


def should_fallback_to_c3d4(stdout: str, stderr: str) -> bool:
    """Return True when CalculiX output indicates 2nd-order element Jacobian distortion."""

    combined = f"{stdout}\n{stderr}".lower()
    return any(pattern in combined for pattern in _C3D4_FALLBACK_PATTERNS)
