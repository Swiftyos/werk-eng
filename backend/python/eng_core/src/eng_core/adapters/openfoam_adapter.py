"""Trustworthy OpenFOAM execution for project-owned and generated CFD cases."""

from __future__ import annotations

import gzip
import json
import math
import os
import re
import shutil
import stat
from dataclasses import replace
from pathlib import Path
from typing import Any

import pint

from ..models import Quantity
from ..units import as_quantity
from .artifact_refs import resolve_artifact_reference
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionOutcome,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    build_unavailable_result,
    compute_directory_hash,
    evaluate_adapter_requirements,
    format_execution_error,
    make_artifact,
    provenance_metadata,
    resolve_backend,
    validate_backend,
)

OPENFOAM_DOCKER_IMAGE = (
    "opencfd/openfoam-default"
    "@sha256:33fb575aa9980d2bc42fd58c75ae698c489293ba30c991380fe3f899c622f319"
)

OPENFOAM_SPEC = ExecutionSpec(
    adapter="openfoam",
    domain="cfd",
    native_binaries=("foamRun", "simpleFoam", "chtMultiRegionSimpleFoam"),
    docker_image=OPENFOAM_DOCKER_IMAGE,
    docker_platforms=("linux/amd64", "linux/arm64"),
    version_args=("-help",),
    install_hint=f"Install OpenFOAM natively or pull {OPENFOAM_DOCKER_IMAGE} for linux/amd64 or linux/arm64.",
    timeout_seconds=600.0,
)

_SUPPORTED_SOLVERS = ("simpleFoam", "foamRun", "chtMultiRegionSimpleFoam")
_NUMBER = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
_NUMBER_RE = re.compile(rf"^{_NUMBER}$")
_RESIDUAL_RE = re.compile(
    r"Solving for\s+([A-Za-z0-9_]+),\s*Initial residual\s*=\s*([^\s,]+)",
    re.IGNORECASE,
)
_POLYMESH_FILES = ("points", "faces", "owner", "neighbour", "boundary")
_CONVERTER_MESH_REL = Path("engbench-gmsh.msh")


def _as_bool(value: Any) -> bool:
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "false", "no", "off")
    return bool(value)


def _finite_float(value: Any, label: str) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError) as exc:
        raise AdapterError(f"{label} must be a finite number") from exc
    if not math.isfinite(result):
        raise AdapterError(f"{label} must be a finite number")
    return result


def _foam_header(object_name: str, class_name: str = "dictionary") -> str:
    return f"""FoamFile
{{
    version     2.0;
    format      ascii;
    class       {class_name};
    object      {object_name};
}}
"""


def stage_openfoam_case(
    *,
    solver: str,
    inlet_velocity_m_s: float,
    kinematic_viscosity_m2_s: float,
    density_kg_m3: float,
    end_time: int,
    residual_target: float,
    inlet_temp_k: float | None = None,
    channel_height_m: float = 0.02,
    channel_length_m: float = 0.1,
    mesh_x: int = 100,
    mesh_y: int = 40,
) -> dict[str, str]:
    """Generate a complete laminar, two-dimensional plane-channel case.

    The inlet uses OpenFOAM 2512's fixedProfile polynomial Function1.  With
    y measured from the lower wall, Ux = 6*Umean*y/H**2*(H-y), whose mean is
    Umean.  Pressure is kinematic; the runner converts its inlet/outlet
    difference to Pa using the configured density.
    """
    if solver != "simpleFoam":
        raise AdapterError(
            f"The generated OpenFOAM case supports simpleFoam only; {solver} requires "
            "a complete project-owned case via cfd.case_dir"
        )
    if inlet_temp_k is not None:
        raise AdapterError(
            "The generated OpenFOAM case is isothermal; thermal cases require "
            "a complete project-owned case via cfd.case_dir"
        )
    u_mean = _finite_float(inlet_velocity_m_s, "inlet_velocity_m_s")
    nu = _finite_float(kinematic_viscosity_m2_s, "kinematic_viscosity_m2_s")
    rho = _finite_float(density_kg_m3, "density_kg_m3")
    height = _finite_float(channel_height_m, "channel_height_m")
    length = _finite_float(channel_length_m, "channel_length_m")
    target = _finite_float(residual_target, "residual_target")
    if u_mean <= 0 or nu <= 0 or rho <= 0 or height <= 0 or length <= 0 or target <= 0:
        raise AdapterError(
            "Generated-channel velocities, properties, dimensions, and residual target must be positive"
        )
    if int(end_time) != end_time or int(end_time) <= 0:
        raise AdapterError("end_time must be a positive integer")
    if int(mesh_x) != mesh_x or int(mesh_y) != mesh_y or mesh_x < 1 or mesh_y < 2:
        raise AdapterError("mesh_x must be positive and mesh_y must be at least two")
    end_time = int(end_time)
    mesh_x, mesh_y = int(mesh_x), int(mesh_y)

    # Function1 polynomial entries are (value, exponent-vector) pairs.
    linear = 6.0 * u_mean / height
    quadratic = -6.0 * u_mean / (height * height)
    solver_tolerance = min(1e-8, target * 0.1)
    width = height
    vertices = [
        (0.0, 0.0, 0.0),
        (length, 0.0, 0.0),
        (length, height, 0.0),
        (0.0, height, 0.0),
        (0.0, 0.0, width),
        (length, 0.0, width),
        (length, height, width),
        (0.0, height, width),
    ]
    vertex_text = "\n".join(f"    ({x:.12g} {y:.12g} {z:.12g})" for x, y, z in vertices)

    files: dict[str, str] = {
        "system/blockMeshDict": _foam_header("blockMeshDict")
        + f"""
scale   1;
vertices
(
{vertex_text}
);
blocks
(
    hex (0 1 2 3 4 5 6 7) ({mesh_x} {mesh_y} 1) simpleGrading (1 1 1)
);
boundary
(
    inlet
    {{
        type patch;
        faces ((0 4 7 3));
    }}
    outlet
    {{
        type patch;
        faces ((1 2 6 5));
    }}
    walls
    {{
        type wall;
        faces ((0 1 5 4) (3 7 6 2));
    }}
    frontAndBack
    {{
        type empty;
        faces ((0 3 2 1) (4 5 6 7));
    }}
);
""",
        "system/controlDict": _foam_header("controlDict")
        + f"""
application     simpleFoam;
startFrom       startTime;
startTime       0;
stopAt          endTime;
endTime         {end_time};
deltaT          1;
writeControl    timeStep;
writeInterval   {max(1, end_time // 5)};
purgeWrite      0;
writeFormat     ascii;
writePrecision  10;
runTimeModifiable false;
functions
{{
    inletPressure
    {{
        type            surfaceFieldValue;
        libs            ("libfieldFunctionObjects.so");
        enabled         true;
        writeControl    timeStep;
        writeInterval   1;
        log             false;
        writeFields     false;
        regionType      patch;
        name            inlet;
        operation       areaAverage;
        fields          (p);
    }}
    outletPressure
    {{
        type            surfaceFieldValue;
        libs            ("libfieldFunctionObjects.so");
        enabled         true;
        writeControl    timeStep;
        writeInterval   1;
        log             false;
        writeFields     false;
        regionType      patch;
        name            outlet;
        operation       areaAverage;
        fields          (p);
    }}
}}
""",
        "system/fvSchemes": _foam_header("fvSchemes")
        + """
ddtSchemes       { default steadyState; }
gradSchemes      { default Gauss linear; }
divSchemes
{
    default         none;
    div(phi,U)      bounded Gauss upwind;
    div((nuEff*dev2(T(grad(U))))) Gauss linear;
}
laplacianSchemes { default Gauss linear corrected; }
interpolationSchemes { default linear; }
snGradSchemes    { default corrected; }
""",
        "system/fvSolution": _foam_header("fvSolution")
        + f"""
solvers
{{
    p
    {{
        solver          GAMG;
        tolerance       {solver_tolerance:.6e};
        relTol          0.01;
        smoother        GaussSeidel;
    }}
    U
    {{
        solver          smoothSolver;
        smoother        symGaussSeidel;
        tolerance       {solver_tolerance:.6e};
        relTol          0.01;
    }}
}}
SIMPLE
{{
    nNonOrthogonalCorrectors 0;
    residualControl
    {{
        p               {target:.6e};
        U               {target:.6e};
    }}
}}
relaxationFactors
{{
    fields      {{ p 0.3; }}
    equations   {{ U 0.7; }}
}}
""",
        "constant/transportProperties": _foam_header("transportProperties")
        + f"""
transportModel  Newtonian;
nu              [0 2 -1 0 0 0 0] {nu:.12e};
rho             [1 -3 0 0 0 0 0] {rho:.12e};
""",
        "constant/turbulenceProperties": _foam_header("turbulenceProperties")
        + """
simulationType  laminar;
""",
        "0/U": _foam_header("U", "volVectorField")
        + f"""
dimensions      [0 1 -1 0 0 0 0];
internalField   uniform ({u_mean:.12g} 0 0);
boundaryField
{{
    inlet
    {{
        type            fixedProfile;
        profile         polynomial
        (
            (({linear:.12e} 0 0) (1 0 0))
            (({quadratic:.12e} 0 0) (2 0 0))
        );
        direction       (0 1 0);
        origin          0;
    }}
    outlet      {{ type zeroGradient; }}
    walls       {{ type noSlip; }}
    frontAndBack {{ type empty; }}
}}
""",
        "0/p": _foam_header("p", "volScalarField")
        + """
dimensions      [0 2 -2 0 0 0 0];
internalField   uniform 0;
boundaryField
{
    inlet       { type zeroGradient; }
    outlet      { type fixedValue; value uniform 0; }
    walls       { type zeroGradient; }
    frontAndBack { type empty; }
}
""",
    }
    return files


def parse_openfoam_log(
    log_text: str, residual_target: float = 1e-4
) -> dict[str, float]:
    """Parse actual solver residuals; custom log tokens are deliberately ignored."""
    target = _finite_float(residual_target, "residual_target")
    if target <= 0:
        raise AdapterError("residual_target must be positive")
    latest: dict[str, float] = {}
    for match in _RESIDUAL_RE.finditer(log_text):
        try:
            value = float(match.group(2))
        except ValueError as exc:
            raise AdapterError(
                f"Malformed OpenFOAM residual {match.group(2)!r}"
            ) from exc
        if not math.isfinite(value):
            raise AdapterError(f"Non-finite OpenFOAM residual {match.group(2)!r}")
        latest[match.group(1)] = value
    out: dict[str, float] = {}
    if latest:
        final = max(latest.values())
        out["final_residual"] = final
        out["converged"] = (
            1.0 if all(value <= target for value in latest.values()) else 0.0
        )
        out["residual_field_count"] = float(len(latest))
        for field, value in sorted(latest.items()):
            out[f"residual_{field}"] = value
    else:
        out["converged"] = 0.0
    if re.search(
        r"\b(?:SIMPLE|PIMPLE)\s+solution converged\b|\bsolution converged\b",
        log_text,
        re.IGNORECASE,
    ):
        out["convergence_message"] = 1.0
    return out


def _comment_header(text: str) -> list[str] | None:
    headers = [
        line.lstrip()[1:].strip().split()
        for line in text.splitlines()
        if line.lstrip().startswith("#") and "time" in line.lstrip()[1:].lower()
    ]
    return headers[-1] if headers else None


def _numeric_rows(text: str, width: int) -> list[list[float]]:
    rows: list[list[float]] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        tokens = line.split()
        if len(tokens) != width or not all(
            _NUMBER_RE.fullmatch(token) for token in tokens
        ):
            return []  # Never silently accept a truncated or malformed data row.
        values = [float(token) for token in tokens]
        if not all(math.isfinite(value) for value in values):
            return []
        rows.append(values)
    return rows


def parse_openfoam_surface_field_value(text: str) -> dict[str, Any]:
    """Parse scalar columns from a real surfaceFieldValue .dat file."""
    header = _comment_header(text)
    if not header or len(header) < 2 or header[0].lower() != "time":
        return {}
    rows = _numeric_rows(text, len(header))
    if not rows:
        return {}
    latest = rows[-1]
    return {
        "time": latest[0],
        "sample_count": len(rows),
        "columns": [
            {"name": name, "value": value}
            for name, value in zip(header[1:], latest[1:], strict=True)
        ],
    }


def parse_openfoam_force_coeffs(text: str) -> dict[str, Any]:
    """Parse total coefficients from standard forceCoeffs coefficient.dat."""
    header = _comment_header(text)
    if not header or len(header) < 2 or header[0].lower() != "time":
        return {}
    rows = _numeric_rows(text, len(header))
    if not rows:
        return {}
    names = {
        "Cd": "drag_coefficient",
        "Cl": "lift_coefficient",
        "Cs": "side_force_coefficient",
        "Cm": "moment_coefficient",
        "CmRoll": "roll_moment_coefficient",
        "CmPitch": "pitch_moment_coefficient",
        "CmYaw": "yaw_moment_coefficient",
    }
    values: dict[str, float] = {}
    columns: list[dict[str, Any]] = []
    for name, value in zip(header[1:], rows[-1][1:], strict=True):
        metric = names.get(name)
        if metric is not None:
            values[metric] = value
            columns.append({"name": name, "metric": metric, "value": value})
    return {
        "time": rows[-1][0],
        "sample_count": len(rows),
        "values": values,
        "columns": columns,
    }


def _case_relative(raw_path: Any) -> Path:
    if not isinstance(raw_path, str) or not raw_path.strip() or "\x00" in raw_path:
        raise AdapterError(
            "cfd.case_dir must be a non-empty safe project-relative directory"
        )
    rel = Path(raw_path)
    if rel.is_absolute() or ".." in rel.parts or rel == Path("."):
        raise AdapterError(
            f"cfd.case_dir must be a dedicated project-relative directory without '..': {raw_path!r}"
        )
    return rel


def _case_directory(project_dir: Path, raw_path: Any) -> tuple[Path, Path]:
    project_root = project_dir.resolve()
    rel = _case_relative(raw_path)
    current = project_root
    for part in rel.parts:
        current = current / part
        if current.is_symlink():
            raise AdapterError(f"cfd.case_dir contains a symlink component: {current}")
    resolved = current.resolve()
    try:
        resolved.relative_to(project_root)
    except ValueError as exc:
        raise AdapterError(
            f"cfd.case_dir escapes the project directory: {raw_path!r}"
        ) from exc
    if not resolved.is_dir():
        raise AdapterError(f"OpenFOAM case directory not found: {raw_path!r}")
    return resolved, rel


def _is_output_relative(rel: Path) -> bool:
    parts = rel.parts
    if not parts:
        return False
    if parts[0] == "postProcessing" or parts[0].startswith("processor"):
        return True
    if len(parts) > 1:
        try:
            if float(parts[0]) > 0:
                return True
        except ValueError:
            pass
    return len(parts) == 1 and (
        parts[0].startswith("log.") or parts[0].endswith(".log")
    )


def _case_input_files(case_dir: Path) -> list[tuple[Path, Path]]:
    """Return (absolute file, case-relative path), rejecting all symlinks."""
    files: list[tuple[Path, Path]] = []
    for root, dirnames, filenames in os.walk(case_dir, followlinks=False):
        root_path = Path(root)
        for name in list(dirnames):
            candidate = root_path / name
            if candidate.is_symlink():
                raise AdapterError(f"OpenFOAM case contains a symlink: {candidate}")
        for name in filenames:
            candidate = root_path / name
            if candidate.is_symlink():
                raise AdapterError(f"OpenFOAM case contains a symlink: {candidate}")
            mode = candidate.lstat().st_mode
            if not stat.S_ISREG(mode):
                raise AdapterError(
                    f"OpenFOAM case input is not a regular file: {candidate}"
                )
            rel = candidate.relative_to(case_dir)
            if not _is_output_relative(rel):
                files.append((candidate, rel))
    return sorted(files, key=lambda item: item[1].as_posix())


def _clean_stage(stage_dir: Path) -> None:
    if stage_dir.is_symlink():
        raise AdapterError(f"OpenFOAM run stage must not be a symlink: {stage_dir}")
    if stage_dir.exists():
        shutil.rmtree(stage_dir)
    stage_dir.mkdir(parents=True, exist_ok=False)


def _control_dict_application(control_dict: Path) -> str:
    if not control_dict.is_file():
        raise AdapterError("OpenFOAM case requires system/controlDict")
    text = control_dict.read_text(encoding="utf-8", errors="replace")
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL)
    match = re.search(r"^\s*application\s+([A-Za-z0-9_]+)\s*;", text, re.MULTILINE)
    if not match:
        raise AdapterError("OpenFOAM system/controlDict must declare application")
    return match.group(1)


def _validate_case_controls(case_dir: Path) -> None:
    """Reject ambiguous restarts, escaping includes, and active case code."""
    control_path = case_dir / "system" / "controlDict"
    text = control_path.read_text(encoding="utf-8", errors="replace")
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL)
    start_from = re.findall(r"^\s*startFrom\s+([A-Za-z0-9_]+)\s*;", text, re.MULTILINE)
    start_time = re.findall(r"^\s*startTime\s+([^\s;]+)\s*;", text, re.MULTILINE)
    try:
        zero_start = len(start_time) == 1 and float(start_time[0]) == 0.0
    except ValueError:
        zero_start = False
    if len(start_from) != 1 or start_from[0] != "startTime" or not zero_start:
        raise AdapterError(
            "OpenFOAM cases must use startFrom startTime with startTime 0; "
            "restart/latestTime cases are not staged implicitly"
        )

    for path in case_dir.rglob("*"):
        if not path.is_file():
            continue
        data = path.read_bytes()
        if b"\x00" in data:
            continue
        candidate = data.decode("utf-8", errors="ignore")
        relative = path.relative_to(case_dir)
        if re.search(
            r"#codeStream|\btype\s+coded\s*;", candidate, re.MULTILINE | re.IGNORECASE
        ):
            raise AdapterError(f"Active OpenFOAM case code is not allowed: {relative}")
        for match in re.finditer(
            r"^\s*#include\s+\"([^\"]+)\"", candidate, re.MULTILINE
        ):
            include = match.group(1)
            include_path = Path(include)
            if (
                include_path.is_absolute()
                or ".." in include_path.parts
                or "$" in include
            ):
                raise AdapterError(f"Unsafe OpenFOAM include {include!r} in {relative}")


def _has_poly_mesh(case_dir: Path) -> bool:
    mesh_dir = case_dir / "constant" / "polyMesh"
    if not mesh_dir.is_dir() or mesh_dir.is_symlink():
        return False
    return all(
        (mesh_dir / name).is_file() or (mesh_dir / f"{name}.gz").is_file()
        for name in _POLYMESH_FILES
    )


def parse_openfoam_boundary_patches(text: str) -> set[str]:
    """Return actual patch entries from a constant/polyMesh/boundary file."""

    cleaned = re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL)
    cleaned = re.sub(r"//[^\n]*", "", cleaned)
    patches: set[str] = set()
    entry_re = re.compile(
        r"^[ \t]*([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*\n?[ \t]*\{([^{}]*)\}",
        re.MULTILINE | re.DOTALL,
    )
    for match in entry_re.finditer(cleaned):
        name, body = match.groups()
        if not re.search(r"\b(?:nFaces|startFace)\b", body):
            continue
        n_faces = re.search(r"\bnFaces\s+(\d+)\s*;", body)
        start_face = re.search(r"\bstartFace\s+(\d+)\s*;", body)
        if n_faces is None or start_face is None:
            raise AdapterError(f"Malformed OpenFOAM boundary patch {name!r}")
        if name in patches:
            raise AdapterError(f"Duplicate OpenFOAM boundary patch {name!r}")
        patches.add(name)
    if not patches:
        raise AdapterError("OpenFOAM polyMesh boundary contained no patch entries")
    return patches


def _required_patch_list(raw_value: Any) -> list[str]:
    if not isinstance(raw_value, list) or not raw_value:
        raise AdapterError(
            "cfd.required_patches must be a non-empty list with mesh_artifact"
        )
    patches: list[str] = []
    for value in raw_value:
        if not isinstance(value, str) or not re.fullmatch(
            r"[A-Za-z0-9_][A-Za-z0-9_.-]*", value
        ):
            raise AdapterError(
                "cfd.required_patches entries must be valid OpenFOAM patch names"
            )
        if value in patches:
            raise AdapterError(f"Duplicate required OpenFOAM patch: {value}")
        patches.append(value)
    return patches


def _scale_gmsh_msh2_to_metres(
    mesh_path: Path, raw_length_unit: Any
) -> tuple[bytes, str, float]:
    """Return a staged MSH2 copy whose node coordinates are in metres."""

    if not isinstance(raw_length_unit, str) or not raw_length_unit.strip():
        raise AdapterError(
            "Referenced Gmsh run does not declare length_unit; rerun meshing with "
            "the current adapter before using its mesh in OpenFOAM"
        )
    length_unit = raw_length_unit.strip()
    try:
        scale = float(as_quantity({"value": 1, "unit": length_unit}).to("m").magnitude)
    except (ValueError, pint.errors.PintError) as exc:
        raise AdapterError(
            f"Referenced Gmsh length_unit is not convertible to metres: {length_unit!r}"
        ) from exc
    if not math.isfinite(scale) or scale <= 0:
        raise AdapterError("Referenced Gmsh length_unit has an invalid metre scale")
    try:
        text = mesh_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise AdapterError(
            "Referenced Gmsh mesh is not readable UTF-8 MSH2 ASCII"
        ) from exc
    lines = text.splitlines()
    if (
        len(lines) < 2
        or lines[0].strip() != "$MeshFormat"
        or lines[1].split()[:2] != ["2.2", "0"]
    ):
        raise AdapterError(
            "OpenFOAM artifact handoff requires ASCII Gmsh MSH 2.2 so its "
            "length units can be scaled explicitly"
        )
    try:
        nodes_start = lines.index("$Nodes")
        node_count = int(lines[nodes_start + 1].strip())
    except (ValueError, IndexError) as exc:
        raise AdapterError("Referenced Gmsh MSH has no valid Nodes section") from exc
    nodes_end = nodes_start + 2 + node_count
    if (
        node_count <= 0
        or nodes_end >= len(lines)
        or lines[nodes_end].strip() != "$EndNodes"
    ):
        raise AdapterError("Referenced Gmsh MSH has a malformed Nodes section")
    if scale != 1.0:
        for index in range(nodes_start + 2, nodes_end):
            parts = lines[index].split()
            if len(parts) != 4:
                raise AdapterError("Referenced Gmsh MSH has a malformed node record")
            try:
                int(parts[0])
                coordinates = [float(value) for value in parts[1:]]
            except ValueError as exc:
                raise AdapterError(
                    "Referenced Gmsh MSH has a malformed node record"
                ) from exc
            if not all(math.isfinite(value) for value in coordinates):
                raise AdapterError(
                    "Referenced Gmsh MSH has non-finite node coordinates"
                )
            scaled = [value * scale for value in coordinates]
            if not all(math.isfinite(value) for value in scaled):
                raise AdapterError(
                    "Referenced Gmsh MSH has non-finite scaled coordinates"
                )
            lines[index] = (
                parts[0] + " " + " ".join(format(value, ".17g") for value in scaled)
            )
        text = "\n".join(lines) + "\n"
    return text.encode("utf-8"), length_unit, scale


def _validate_gmsh_msh2_physical_groups(
    mesh_path: Path, required_patches: list[str]
) -> None:
    """Reject ASCII MSH2 files whose named patches have no tagged elements.

    Other MSH versions remain subject to gmshToFoam and the converted-polyMesh
    checks below.  In particular, physical names alone do not establish group
    membership: Mesh.SaveAll=1 can write every element with physical tag zero.
    """
    text = mesh_path.read_text(encoding="utf-8", errors="replace")
    lines = text.splitlines()
    if len(lines) < 2 or lines[0].strip() != "$MeshFormat":
        return
    format_parts = lines[1].split()
    if len(format_parts) < 3 or format_parts[:2] != ["2.2", "0"]:
        return

    patch_ids: dict[str, int] = {}
    tagged_counts: dict[int, int] = {}
    index = 0
    while index < len(lines):
        section = lines[index].strip()
        if section == "$PhysicalNames":
            index += 1
            if index >= len(lines):
                raise AdapterError("Malformed Gmsh MSH PhysicalNames section")
            try:
                name_count = int(lines[index].strip())
            except ValueError as exc:
                raise AdapterError("Malformed Gmsh MSH PhysicalNames count") from exc
            for line in lines[index + 1 : index + 1 + name_count]:
                match = re.fullmatch(r'\s*(\d+)\s+(\d+)\s+"([^"]+)"\s*', line)
                if match is None:
                    raise AdapterError("Malformed Gmsh MSH physical-name record")
                dimension, raw_id, name = match.groups()
                if dimension == "2" and name in required_patches:
                    patch_ids[name] = int(raw_id)
            index += name_count + 1
            continue
        if section == "$Elements":
            index += 1
            if index >= len(lines):
                raise AdapterError("Malformed Gmsh MSH Elements section")
            try:
                element_count = int(lines[index].strip())
            except ValueError as exc:
                raise AdapterError("Malformed Gmsh MSH element count") from exc
            for line in lines[index + 1 : index + 1 + element_count]:
                parts = line.split()
                if len(parts) < 3:
                    raise AdapterError("Malformed Gmsh MSH element record")
                try:
                    tag_count = int(parts[2])
                    physical_id = int(parts[3]) if tag_count else 0
                except (ValueError, IndexError) as exc:
                    raise AdapterError("Malformed Gmsh MSH element tags") from exc
                if tag_count < 0 or len(parts) < 3 + tag_count:
                    raise AdapterError("Malformed Gmsh MSH element tags")
                if physical_id > 0:
                    tagged_counts[physical_id] = tagged_counts.get(physical_id, 0) + 1
            index += element_count + 1
            continue
        index += 1

    missing = [
        name
        for name in required_patches
        if name not in patch_ids or tagged_counts.get(patch_ids[name], 0) == 0
    ]
    if missing:
        raise AdapterError(
            "Gmsh MSH required patches have no tagged elements: "
            + ", ".join(missing)
            + "; export physical groups with nonzero element tags "
            "(Mesh.SaveAll=1 can discard them)"
        )


def _validate_converted_mesh(case_dir: Path, required_patches: list[str]) -> list[str]:
    if not _has_poly_mesh(case_dir):
        raise AdapterError(
            "gmshToFoam completed without producing a complete constant/polyMesh"
        )
    mesh_dir = case_dir / "constant" / "polyMesh"
    boundary = mesh_dir / "boundary"
    compressed = mesh_dir / "boundary.gz"
    if boundary.is_file():
        text = boundary.read_text(encoding="utf-8", errors="replace")
    elif compressed.is_file():
        with gzip.open(compressed, "rt", encoding="utf-8", errors="replace") as stream:
            text = stream.read()
    else:
        raise AdapterError("Converted OpenFOAM polyMesh has no boundary file")
    patches = parse_openfoam_boundary_patches(text)
    missing = sorted(set(required_patches) - patches)
    if missing:
        raise AdapterError(
            "Converted OpenFOAM mesh is missing required patches: " + ", ".join(missing)
        )
    return sorted(patches)


def _pressure_mode(case_dir: Path) -> str | None:
    path = case_dir / "0" / "p"
    if not path.is_file():
        return None
    text = path.read_text(encoding="utf-8", errors="replace")
    match = re.search(r"^\s*dimensions\s*\[([^]]+)\]", text, re.MULTILINE)
    if not match:
        return None
    values = match.group(1).split()
    if values[:3] == ["0", "2", "-2"]:
        return "kinematic"
    if values[:3] == ["1", "-1", "-2"]:
        return "physical"
    return None


def _surface_field(column_name: str) -> tuple[str, str] | None:
    match = re.fullmatch(r"([A-Za-z0-9_]+)\((.*)\)", column_name.strip())
    if not match:
        return None
    return match.group(1), match.group(2)


def _metric_stem(value: str) -> str:
    stem = re.sub(r"[^A-Za-z0-9_]+", "_", value).strip("_").lower()
    return stem or "output"


def _output_files(stage_dir: Path) -> list[Path]:
    root = stage_dir / "postProcessing"
    if not root.exists():
        return []
    if root.is_symlink():
        raise AdapterError("OpenFOAM postProcessing output must not be a symlink")
    outputs: list[Path] = []
    for root_raw, dirnames, filenames in os.walk(root, followlinks=False):
        root_path = Path(root_raw)
        for name in dirnames:
            if (root_path / name).is_symlink():
                raise AdapterError(
                    f"OpenFOAM output contains a symlink: {root_path / name}"
                )
        for name in filenames:
            path = root_path / name
            if path.is_symlink():
                raise AdapterError(f"OpenFOAM output contains a symlink: {path}")
            if path.is_file() and path.suffix == ".dat":
                outputs.append(path)
    return sorted(outputs)


def _function_name(stage_dir: Path, path: Path) -> str:
    rel = path.relative_to(stage_dir)
    parts = rel.parts
    return (
        parts[1]
        if len(parts) > 3 and parts[0] == "postProcessing"
        else path.parent.parent.name
    )


def _execution_spec(
    binary: str, timeout_seconds: float, *, log_name: str = "openfoam"
) -> ExecutionSpec:
    # One native binary only: availability can never select a different solver.
    return replace(
        OPENFOAM_SPEC,
        adapter=log_name,
        native_binaries=(binary,),
        timeout_seconds=timeout_seconds,
    )


class _OpenFOAMRunner:
    implementation_name = "openfoam"
    version = "0.2.0"
    domain = "cfd"
    requires_build = False

    def __init__(
        self, runtime: ExecutionRuntime | None = None, *, name: str = "cfd"
    ) -> None:
        self.name = name
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        return self.runtime.probe(OPENFOAM_SPEC, backend=validate_backend(backend))

    def source_paths(
        self,
        spine: Any,
        project_dir: str | Path | None = None,
        parameters: dict[str, Any] | None = None,
    ) -> list[str]:
        """Return every effective project-owned case input for hashing."""
        config = adapter_config(spine, self.name, parameters or {})
        if "case_dir" not in config:
            return []
        root = Path(project_dir) if project_dir is not None else Path.cwd()
        case_dir, rel = _case_directory(root.resolve(), config.get("case_dir"))
        return [
            (rel / file_rel).as_posix() for _, file_rel in _case_input_files(case_dir)
        ]

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        requested_backend = resolve_backend(context.parameters, config)
        timeout_seconds = _finite_float(
            config.get("timeout_seconds", OPENFOAM_SPEC.timeout_seconds),
            "timeout_seconds",
        )
        if timeout_seconds <= 0:
            raise AdapterError("timeout_seconds must be positive")
        residual_target = _finite_float(
            config.get("residual_target", 1e-4), "residual_target"
        )
        if residual_target <= 0:
            raise AdapterError("residual_target must be positive")
        require_converged = _as_bool(config.get("require_converged", True))
        default_density = 1000.0 if "case_dir" not in config else 1.225
        rho = float(
            as_quantity(
                config.get("density", {"value": default_density, "unit": "kg/m**3"})
            )
            .to("kg/m**3")
            .magnitude
        )
        if not math.isfinite(rho) or rho <= 0:
            raise AdapterError("density must be positive and finite")

        generated = "case_dir" not in config
        has_mesh_artifact = "mesh_artifact" in config
        raw_mesh_artifact = config.get("mesh_artifact")
        mesh_converter: str | None = None
        required_patches: list[str] = []
        mesh_metadata: dict[str, Any] = {}
        if has_mesh_artifact:
            if generated:
                raise AdapterError(
                    "cfd.mesh_artifact requires a project-owned cfd.case_dir"
                )
            if config.get("mesh_converter") != "gmshToFoam":
                raise AdapterError(
                    "cfd.mesh_converter must explicitly be 'gmshToFoam' with mesh_artifact"
                )
            mesh_converter = "gmshToFoam"
            required_patches = _required_patch_list(config.get("required_patches"))
        elif "mesh_converter" in config or "required_patches" in config:
            raise AdapterError(
                "cfd.mesh_converter and cfd.required_patches require mesh_artifact"
            )

        stage_dir = context.run_dir / "stage"
        _clean_stage(stage_dir)
        inputs = []
        case_dir_label: str | None = None

        if generated:
            solver = str(config.get("solver", "simpleFoam"))
            if solver not in _SUPPORTED_SOLVERS:
                raise AdapterError(
                    f"Unsupported OpenFOAM solver {solver!r}; expected one of {_SUPPORTED_SOLVERS}"
                )
            if solver != "simpleFoam":
                raise AdapterError(
                    f"{solver} requires a complete project-owned case via cfd.case_dir; "
                    "the generated case is available only for simpleFoam"
                )
            inlet_vel = float(
                as_quantity(config.get("inlet_velocity", {"value": 0.1, "unit": "m/s"}))
                .to("m/s")
                .magnitude
            )
            nu = float(
                as_quantity(
                    config.get("kinematic_viscosity", {"value": 1e-6, "unit": "m**2/s"})
                )
                .to("m**2/s")
                .magnitude
            )
            end_time = int(config.get("end_time", 1000))
            staged = stage_openfoam_case(
                solver=solver,
                inlet_velocity_m_s=inlet_vel,
                kinematic_viscosity_m2_s=nu,
                density_kg_m3=rho,
                end_time=end_time,
                residual_target=residual_target,
                inlet_temp_k=(
                    float(as_quantity(config["inlet_temperature"]).to("K").magnitude)
                    if "inlet_temperature" in config
                    else None
                ),
                channel_height_m=float(
                    as_quantity(
                        config.get("channel_height", {"value": 0.02, "unit": "m"})
                    )
                    .to("m")
                    .magnitude
                ),
                channel_length_m=float(
                    as_quantity(
                        config.get("channel_length", {"value": 0.1, "unit": "m"})
                    )
                    .to("m")
                    .magnitude
                ),
                mesh_x=int(config.get("mesh_x", 100)),
                mesh_y=int(config.get("mesh_y", 40)),
            )
            _, input_hash = self.runtime.stage_files(stage_dir, staged)
            inputs = [
                make_artifact(
                    stage_dir / rel,
                    context.project_dir,
                    "openfoam-case-input",
                    "application/octet-stream",
                )
                for rel in sorted(staged)
            ]
        else:
            case_dir_label = str(config.get("case_dir"))
            case_dir, _ = _case_directory(context.project_dir, config.get("case_dir"))
            case_files = _case_input_files(case_dir)
            if not case_files:
                raise AdapterError(
                    f"OpenFOAM case directory contains no input files: {case_dir_label}"
                )
            staged_bytes = {
                rel.as_posix(): path.read_bytes() for path, rel in case_files
            }
            inputs = [
                make_artifact(
                    path,
                    context.project_dir,
                    "openfoam-case-input",
                    "application/octet-stream",
                )
                for path, _ in case_files
            ]
            if has_mesh_artifact:
                resolved_mesh = resolve_artifact_reference(
                    context.project_dir,
                    raw_mesh_artifact,
                    role="mesh-msh",
                    adapter="meshing",
                )
                staged_mesh_name = _CONVERTER_MESH_REL.as_posix()
                if staged_mesh_name in staged_bytes:
                    raise AdapterError(
                        f"OpenFOAM case conflicts with staged mesh path: {staged_mesh_name}"
                    )
                _validate_gmsh_msh2_physical_groups(
                    resolved_mesh.path, required_patches
                )
                scaled_mesh, mesh_length_unit, mesh_scale_to_m = (
                    _scale_gmsh_msh2_to_metres(
                        resolved_mesh.path,
                        resolved_mesh.run_metadata.get("length_unit"),
                    )
                )
                staged_bytes[staged_mesh_name] = scaled_mesh
                inputs.append(resolved_mesh.artifact)
                mesh_metadata = {
                    "mesh_artifact": resolved_mesh.descriptor(
                        context.project_dir.resolve()
                    ),
                    "mesh_source_run_id": resolved_mesh.run_id,
                    "mesh_source_adapter": resolved_mesh.run_adapter,
                    "mesh_staged_path": staged_mesh_name,
                    "mesh_length_unit": mesh_length_unit,
                    "mesh_scale_to_m": mesh_scale_to_m,
                }
            _, input_hash = self.runtime.stage_files(stage_dir, staged_bytes)
            application = _control_dict_application(
                stage_dir / "system" / "controlDict"
            )
            configured_solver = config.get("solver")
            solver = (
                str(configured_solver) if configured_solver is not None else application
            )
            if solver != application:
                raise AdapterError(
                    f"Configured OpenFOAM solver {solver!r} does not match controlDict application {application!r}"
                )
            if solver not in _SUPPORTED_SOLVERS:
                raise AdapterError(
                    f"Unsupported OpenFOAM solver {solver!r}; expected one of {_SUPPORTED_SOLVERS}"
                )

        # Validate generated controlDict too, so config and the executed case agree.
        application = _control_dict_application(stage_dir / "system" / "controlDict")
        if application != solver:
            raise AdapterError(
                f"Selected solver {solver!r} does not match controlDict application {application!r}"
            )
        _validate_case_controls(stage_dir)

        if has_mesh_artifact:
            # The referenced MSH is authoritative; never reuse a mutable case mesh.
            existing_mesh = stage_dir / "constant" / "polyMesh"
            if existing_mesh.is_symlink():
                raise AdapterError("Staged OpenFOAM polyMesh must not be a symlink")
            if existing_mesh.is_dir():
                shutil.rmtree(existing_mesh)
            elif existing_mesh.exists():
                existing_mesh.unlink()

        has_mesh = _has_poly_mesh(stage_dir)
        block_mesh_dict = stage_dir / "system" / "blockMeshDict"
        if not has_mesh and not block_mesh_dict.is_file() and not has_mesh_artifact:
            raise AdapterError(
                "OpenFOAM case requires a mesh in constant/polyMesh or system/blockMeshDict"
            )
        needs_block_mesh = not has_mesh and not has_mesh_artifact
        solver_spec = _execution_spec(solver, timeout_seconds)
        block_spec = _execution_spec(
            "blockMesh", timeout_seconds, log_name="openfoam-blockMesh"
        )
        converter_spec = (
            _execution_spec(
                "gmshToFoam", timeout_seconds, log_name="openfoam-gmshToFoam"
            )
            if has_mesh_artifact
            else None
        )
        backend = requested_backend
        if backend == "auto" and (needs_block_mesh or converter_spec is not None):
            # Mesh generation/conversion and the solver must use the same backend.
            if converter_spec is not None:
                native_ready = all(
                    self.runtime.find_native_binary(spec) is not None
                    for spec in (converter_spec, solver_spec)
                )
            else:
                native_ready = all(
                    self.runtime.find_native_binary(spec) is not None
                    for spec in (block_spec, solver_spec)
                )
            backend = "native" if native_ready else "docker"

        common_metadata: dict[str, Any] = {
            "solver": solver,
            "case_dir": case_dir_label,
            "generated_case": generated,
            "require_converged": require_converged,
            "residual_target": residual_target,
            "mesh_converter": mesh_converter,
            "required_patches": required_patches,
            **mesh_metadata,
        }
        converter_outcome: ExecutionOutcome | None = None
        converted_patches: list[str] = []
        if converter_spec is not None:
            converter_outcome = self.runtime.execute(
                converter_spec,
                [_CONVERTER_MESH_REL.as_posix()],
                run_dir=context.run_dir,
                work_dir=stage_dir,
                backend=backend,
                timeout_seconds=timeout_seconds,
                docker_command=[
                    "gmshToFoam",
                    # The image entrypoint cd's to $HOME despite Docker -w.
                    # An absolute input path avoids its misleading missing-file abort.
                    f"{OPENFOAM_SPEC.docker_workdir}/{_CONVERTER_MESH_REL.as_posix()}",
                    "-case",
                    OPENFOAM_SPEC.docker_workdir,
                ],
                input_hash=input_hash,
            )
            if not converter_outcome.available:
                return build_unavailable_result(
                    self.name,
                    converter_outcome,
                    context.run_dir,
                    context.project_dir,
                    inputs,
                    {
                        **common_metadata,
                        "commands": {
                            "blockMesh": [],
                            "gmshToFoam": converter_outcome.command,
                            "solver": [],
                        },
                    },
                )
            if not converter_outcome.succeeded:
                raise AdapterError(
                    f"gmshToFoam failed: {format_execution_error(self.name, converter_outcome)}"
                )
            converted_patches = _validate_converted_mesh(stage_dir, required_patches)
            common_metadata["converted_patches"] = converted_patches
            input_hash = compute_directory_hash(stage_dir)

        block_outcome: ExecutionOutcome | None = None
        if needs_block_mesh:
            block_outcome = self.runtime.execute(
                block_spec,
                [],
                run_dir=context.run_dir,
                work_dir=stage_dir,
                backend=backend,
                timeout_seconds=timeout_seconds,
                docker_command=["blockMesh", "-case", OPENFOAM_SPEC.docker_workdir],
                input_hash=input_hash,
            )
            if not block_outcome.available:
                return build_unavailable_result(
                    self.name,
                    block_outcome,
                    context.run_dir,
                    context.project_dir,
                    inputs,
                    {
                        **common_metadata,
                        "commands": {
                            "blockMesh": block_outcome.command,
                            "gmshToFoam": [],
                            "solver": [],
                        },
                    },
                )
            if not block_outcome.succeeded:
                raise AdapterError(
                    f"blockMesh failed: {format_execution_error(self.name, block_outcome)}"
                )
            if not _has_poly_mesh(stage_dir):
                raise AdapterError(
                    "blockMesh completed without producing a complete constant/polyMesh"
                )

        outcome = self.runtime.execute(
            solver_spec,
            [],
            run_dir=context.run_dir,
            work_dir=stage_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            docker_command=[solver, "-case", OPENFOAM_SPEC.docker_workdir],
            input_hash=input_hash,
        )
        commands = {
            "blockMesh": block_outcome.command if block_outcome else [],
            "gmshToFoam": converter_outcome.command if converter_outcome else [],
            "solver": outcome.command,
        }
        if not outcome.available:
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
                {**common_metadata, "commands": commands},
            )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))

        parsed_log = parse_openfoam_log(
            outcome.stdout + "\n" + outcome.stderr,
            residual_target=residual_target,
        )
        if "final_residual" not in parsed_log:
            raise AdapterError(
                f"{solver} log contained no supported OpenFOAM residual records"
            )
        converged = bool(parsed_log.get("converged"))
        if require_converged and not converged:
            raise AdapterError(
                f"{solver} did not converge: final maximum initial residual "
                f"{parsed_log['final_residual']:.6g} exceeds {residual_target:.6g}; "
                "inspect the solver log or explicitly set require_converged: false"
            )

        output_paths = _output_files(stage_dir)
        parsed_outputs: list[dict[str, Any]] = []
        metrics: dict[str, Quantity] = {}
        physical_metric_keys: set[str] = set()
        pressure_samples: dict[str, list[tuple[float, str, float]]] = {}
        pressure_mode = _pressure_mode(stage_dir)
        force_output_count = sum(
            path.name == "coefficient.dat" for path in output_paths
        )

        for path in output_paths:
            rel = path.relative_to(stage_dir).as_posix()
            function = _function_name(stage_dir, path)
            text = path.read_text(encoding="utf-8", errors="replace")
            if path.name == "surfaceFieldValue.dat":
                parsed = parse_openfoam_surface_field_value(text)
                if not parsed:
                    parsed_outputs.append(
                        {
                            "path": rel,
                            "kind": "unsupported-surfaceFieldValue",
                            "function": function,
                        }
                    )
                    continue
                record: dict[str, Any] = {
                    "path": rel,
                    "kind": "surfaceFieldValue",
                    "function": function,
                    **parsed,
                }
                parsed_outputs.append(record)
                for column in parsed["columns"]:
                    parsed_field = _surface_field(str(column["name"]))
                    if parsed_field is None:
                        continue
                    operation, field = parsed_field
                    if operation not in ("areaAverage", "areaIntegrate"):
                        continue
                    unit: str | None = None
                    if field == "p" and pressure_mode == "kinematic":
                        unit = (
                            "m**2/s**2" if operation == "areaAverage" else "m**4/s**2"
                        )
                    elif field == "p" and pressure_mode == "physical":
                        unit = "Pa" if operation == "areaAverage" else "N"
                    elif field == "T":
                        unit = "K" if operation == "areaAverage" else "K*m**2"
                    elif field in ("U", "mag(U)"):
                        unit = "m/s" if operation == "areaAverage" else "m**3/s"
                    elif field == "rho":
                        unit = "kg/m**3" if operation == "areaAverage" else "kg/m"
                    elif field == "nu":
                        unit = "m**2/s" if operation == "areaAverage" else "m**4/s"
                    if unit is None:
                        continue
                    key = f"{_metric_stem(function)}_{_metric_stem(field)}"
                    if key in metrics:
                        key = f"{key}_{_metric_stem(operation)}"
                    suffix = 2
                    base_key = key
                    while key in metrics:
                        key = f"{base_key}_{suffix}"
                        suffix += 1
                    value = float(column["value"])
                    metrics[key] = Quantity(value=value, unit=unit)
                    physical_metric_keys.add(key)
                    column["metric"] = key
                    column["unit"] = unit
                    if field == "p" and operation == "areaAverage":
                        function_lower = function.lower()
                        sample = (value, key, float(parsed["time"]))
                        if "inlet" in function_lower:
                            pressure_samples.setdefault("inlet", []).append(sample)
                        elif "outlet" in function_lower:
                            pressure_samples.setdefault("outlet", []).append(sample)
            elif path.name == "coefficient.dat":
                parsed = parse_openfoam_force_coeffs(text)
                if not parsed:
                    parsed_outputs.append(
                        {
                            "path": rel,
                            "kind": "unsupported-forceCoeffs",
                            "function": function,
                        }
                    )
                    continue
                record = {
                    "path": rel,
                    "kind": "forceCoeffs",
                    "function": function,
                    **parsed,
                }
                parsed_outputs.append(record)
                prefix = f"{_metric_stem(function)}_" if force_output_count > 1 else ""
                for key, value in parsed["values"].items():
                    metric_key = prefix + key
                    metrics[metric_key] = Quantity(value=value, unit="dimensionless")
                    physical_metric_keys.add(metric_key)
            else:
                # Preserve other real .dat outputs as evidence without inventing metrics.
                parsed_outputs.append(
                    {"path": rel, "kind": "unparsed", "function": function}
                )

        if {"inlet", "outlet"}.issubset(pressure_samples) and pressure_mode is not None:
            inlet_samples = pressure_samples["inlet"]
            outlet_samples = pressure_samples["outlet"]
            if len(inlet_samples) != 1 or len(outlet_samples) != 1:
                raise AdapterError(
                    "OpenFOAM pressure drop requires unique inlet and outlet areaAverage(p) outputs"
                )
            inlet_value, _, inlet_time = inlet_samples[0]
            outlet_value, _, outlet_time = outlet_samples[0]
            if inlet_time != outlet_time:
                raise AdapterError(
                    f"OpenFOAM pressure samples have different times: inlet={inlet_time}, outlet={outlet_time}"
                )
            scale = rho if pressure_mode == "kinematic" else 1.0
            metrics["pressure_drop"] = Quantity(
                value=(inlet_value - outlet_value) * scale, unit="Pa"
            )
            physical_metric_keys.add("pressure_drop")
            for record in parsed_outputs:
                if record.get("kind") == "surfaceFieldValue":
                    record["pressure_mode"] = pressure_mode
                    record["density_kg_m3"] = (
                        rho if pressure_mode == "kinematic" else None
                    )

        if not physical_metric_keys:
            raise AdapterError(
                "OpenFOAM run produced no supported physical output metrics; expected real "
                "surfaceFieldValue .dat data or forceCoeffs coefficient.dat"
            )
        if generated and "pressure_drop" not in metrics:
            raise AdapterError(
                "Generated simpleFoam case did not produce parseable inlet/outlet surfaceFieldValue pressure outputs"
            )

        metrics["final_residual"] = Quantity(
            value=parsed_log["final_residual"], unit="dimensionless"
        )
        metrics["converged"] = Quantity(value=1.0 if converged else 0.0, unit="count")

        commands_json = {key: list(value) for key, value in commands.items()}
        report_payload = {
            "adapter": self.name,
            "implementation": self.implementation_name,
            "version": self.version,
            "solver": solver,
            "case_dir": case_dir_label,
            "generated_case": generated,
            "require_converged": require_converged,
            "residual_target": residual_target,
            "mesh_converter": mesh_converter,
            "required_patches": required_patches,
            **mesh_metadata,
            "converted_patches": converted_patches,
            "residual_semantics": "maximum of the latest Initial residual for each solved field",
            "parsed_log": parsed_log,
            "outputs": parsed_outputs,
            "commands": commands_json,
            "input_hash": input_hash,
            "input_files": [artifact.model_dump(mode="json") for artifact in inputs],
        }
        report_path = context.run_dir / "openfoam-report.json"
        report_path.write_text(
            json.dumps(report_payload, indent=2, allow_nan=False) + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        artifacts = [report_artifact]
        evidence = [report_artifact.path]

        log_candidates: list[tuple[Path | None, str]] = []
        if converter_outcome is not None:
            log_candidates.extend(
                [
                    (converter_outcome.stdout_path, "openfoam-gmshToFoam-log"),
                    (converter_outcome.stderr_path, "openfoam-gmshToFoam-log"),
                ]
            )
        if block_outcome is not None:
            log_candidates.extend(
                [
                    (block_outcome.stdout_path, "openfoam-blockmesh-log"),
                    (block_outcome.stderr_path, "openfoam-blockmesh-log"),
                ]
            )
        log_candidates.extend(
            [
                (outcome.stdout_path, "openfoam-solver-log"),
                (outcome.stderr_path, "openfoam-solver-log"),
            ]
        )
        for log_path, role in log_candidates:
            if log_path is not None and log_path.is_file():
                artifact = make_artifact(
                    log_path, context.project_dir, role, "text/plain"
                )
                artifacts.append(artifact)
                evidence.append(artifact.path)
        for path in output_paths:
            artifact = make_artifact(
                path, context.project_dir, "openfoam-output", "text/plain"
            )
            artifacts.append(artifact)
            evidence.append(artifact.path)

        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, evidence
        )
        metadata = provenance_metadata(
            outcome,
            status,
            {
                **common_metadata,
                "converged": converged,
                "commands": commands_json,
                "blockMesh_command": commands_json["blockMesh"],
                "gmshToFoam_command": commands_json["gmshToFoam"],
                "solver_command": commands_json["solver"],
                "output_files": [
                    path.relative_to(stage_dir).as_posix() for path in output_paths
                ],
                "physical_output_metrics": sorted(physical_metric_keys),
                "blockMesh_duration_seconds": block_outcome.duration_seconds
                if block_outcome
                else None,
                "gmshToFoam_duration_seconds": converter_outcome.duration_seconds
                if converter_outcome
                else None,
                "gmshToFoam_input_hash": converter_outcome.input_hash
                if converter_outcome
                else None,
            },
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=artifacts,
            inputs=inputs,
            metadata=metadata,
            command=outcome.command,
        )
