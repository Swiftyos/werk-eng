"""Thin MCP boundary; all engineering behavior remains in eng_core."""

from __future__ import annotations

from collections.abc import Callable
from functools import lru_cache, wraps
from typing import Any, ParamSpec, TypeVar

import yaml
from eng_core.adapters.base import AdapterError, AdapterRegistry
from eng_core.adapters.registry import default_registry
from eng_core.hardware.base import (
    HardwareApprovalError,
    HardwareError,
    HardwareSafetyError,
)
from eng_core.service import EngineeringService
from eng_core.workshop import validate_workshop as core_validate_workshop

try:
    from mcp.server.mcpserver import MCPServer
except ImportError:  # Existing installations before Update all
    from mcp.server.fastmcp import FastMCP as MCPServer
from mcp.types import ToolAnnotations
from pydantic import ValidationError

P = ParamSpec("P")
R = TypeVar("R")

mcp = MCPServer(
    "eng-mcp",
    instructions="Inspect and modify a project spine, build compiled artifacts, evaluate portable workshop profiles, run provenance-tracked engineering adapters, and execute approval-gated hardware/traveler workflows.",
)

_READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False)
_WRITE_NON_DESTRUCTIVE = ToolAnnotations(readOnlyHint=False, destructiveHint=False)
_WRITE_DESTRUCTIVE = ToolAnnotations(readOnlyHint=False, destructiveHint=True)


@lru_cache(maxsize=1)
def _cached_registry() -> AdapterRegistry:
    return default_registry()


def service(project_path: str) -> EngineeringService:
    return EngineeringService(project_path, registry=_cached_registry())


def _format_validation_error(exc: ValidationError) -> str:
    items: list[str] = []
    for err in exc.errors(include_url=False):
        loc = ".".join(str(part) for part in err.get("loc", ())) or "input"
        msg = str(err.get("msg", "invalid value"))
        items.append(f"{loc}: {msg}")
    summary = "; ".join(items) if items else str(exc)
    return (
        f"Validation error: {summary}. "
        "Check parameter types and schema, or run eng_validate / eng_inspect."
    )


def _format_tool_error(exc: Exception) -> str:
    if isinstance(exc, ValidationError):
        return _format_validation_error(exc)
    if isinstance(exc, HardwareApprovalError):
        return (
            f"Hardware approval required: {exc}. "
            "Obtain explicit human approval and pass "
            "approval={'approved': True, 'approver': '<name>', 'reason': '<reason>'}."
        )
    if isinstance(exc, HardwareSafetyError):
        return (
            f"Hardware safety limit exceeded: {exc}. "
            "Adjust parameters within the equipment safety_limits in workshop.yaml "
            "(run eng_validate_workshop to inspect)."
        )
    if isinstance(exc, HardwareError):
        msg = str(exc)
        if "eng_" in msg:
            return f"Hardware error: {msg}"
        return (
            f"Hardware error: {msg}. "
            "Check equipment configuration with eng_validate_workshop or eng_list_hardware_drivers."
        )
    if isinstance(exc, AdapterError):
        msg = str(exc)
        if "eng_" in msg:
            return f"Adapter error: {msg}"
        return (
            f"Adapter error: {msg}. "
            "Run eng_list_adapters / eng_probe_adapters to verify availability, "
            "or eng_validate / eng_inspect to check the project."
        )
    if isinstance(exc, yaml.YAMLError):
        return (
            f"YAML syntax error: {exc}. "
            "Fix the YAML syntax and re-run eng_validate or eng_validate_workshop."
        )
    if isinstance(exc, FileNotFoundError):
        target = exc.filename or str(exc)
        return (
            f"File not found: {target}. "
            "Verify the path, create a project with eng_create_project, "
            "or write scripts with eng_write_source."
        )
    if isinstance(exc, ValueError):
        msg = str(exc)
        if "eng_" in msg:
            return msg
        return f"{msg}. Check inputs or run eng_inspect / eng_validate."
    if isinstance(exc, RuntimeError):
        msg = str(exc)
        if "eng_" in msg:
            return msg
        return f"{msg}. Run eng_inspect to check project state and recent runs."
    if isinstance(exc, OSError):
        detail = exc.strerror or str(exc)
        location = f" ({exc.filename})" if exc.filename else ""
        return f"Filesystem error{location}: {detail}. Verify the path and permissions."
    return f"{type(exc).__name__}: {exc}"


def _format_mcp_errors(fn: Callable[P, R]) -> Callable[P, R]:
    """Convert raw core/validation/OS errors into concise, actionable MCP messages."""

    @wraps(fn)
    def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
        try:
            return fn(*args, **kwargs)
        except (
            ValidationError,
            HardwareApprovalError,
            HardwareSafetyError,
            HardwareError,
            AdapterError,
            yaml.YAMLError,
            FileNotFoundError,
            ValueError,
            RuntimeError,
            OSError,
        ) as exc:
            formatted = _format_tool_error(exc)
            if isinstance(exc, (ValidationError, ValueError)):
                raise ValueError(formatted) from exc
            raise RuntimeError(formatted) from exc

    return wrapper


@mcp.tool(
    name="eng_create_project",
    description="Bootstrap an empty project directory with a minimal valid spine and scripts directory.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_create_project(
    project_path: str, name: str, description: str | None = None
) -> dict[str, Any]:
    return EngineeringService.create_project(project_path, name, description)


@mcp.tool(
    name="eng_write_source",
    description="Atomically write a UTF-8 Python source file below the project scripts directory with optimistic SHA-256 concurrency checks.",
    annotations=_WRITE_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_write_source(
    project_path: str,
    path: str,
    content: str,
    expected_sha256: str | None = None,
) -> dict[str, Any]:
    return EngineeringService.write_source(project_path, path, content, expected_sha256)


@mcp.tool(
    name="eng_inspect",
    description="Read the recursive spine, validation, freshness, runs, and artifacts (or pass section='electronics' for a unified PCB/ERC/DRC/wiring/RF/SPICE/traveler snapshot).",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_inspect(
    project_path: str, section: str | None = None
) -> dict[str, Any]:
    with service(project_path) as svc:
        if section == "electronics":
            return svc.inspect_electronics()
        return svc.inspect()


@mcp.tool(
    name="eng_validate",
    description="Validate units, graph structure, interfaces, scripts, variants, and evidence rules.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_validate(project_path: str) -> dict[str, Any]:
    return service(project_path).validate().model_dump(mode="json")


@mcp.tool(
    name="eng_build",
    description="Run project generative scripts and compile STEP, USDA, glTF, and mesh artifacts.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_build(project_path: str) -> dict[str, Any]:
    return service(project_path).build()


@mcp.tool(
    name="eng_run",
    description="Build and execute a named solver adapter with provenance, optional backend override ('auto'|'native'|'docker'), forced rebuild, and requirement results.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_run(
    project_path: str,
    adapter: str = "geometry_check",
    workshop_path: str | None = None,
    backend: str = "auto",
    parameters: dict[str, Any] | None = None,
    force_build: bool = False,
) -> dict[str, Any]:
    return service(project_path).run(
        adapter,
        workshop_path=workshop_path,
        parameters=parameters,
        backend=backend,
        force_build=force_build,
    )


@mcp.tool(
    name="eng_get_run",
    description="Read one immutable solver, build, measurement, or hardware provenance record.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_get_run(project_path: str, run_id: str) -> dict[str, Any]:
    return service(project_path).get_run(run_id)


@mcp.tool(
    name="eng_update_node",
    description="Validate and atomically apply a JSON merge patch to one spine node.",
    annotations=_WRITE_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_update_node(
    project_path: str,
    node_id: str,
    patch: dict[str, Any],
    expected_revision_id: str | None = None,
    author: str = "agent",
    message: str | None = None,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.update_node(
            node_id,
            patch,
            expected_revision_id=expected_revision_id,
            author=author,
            message=message,
        )


@mcp.tool(
    name="eng_list_adapters",
    description="List solver adapters available through the core registry.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_list_adapters(project_path: str | None = None) -> dict[str, Any]:
    if project_path:
        return {"adapters": service(project_path).list_adapters()}
    return {"adapters": _cached_registry().names()}


@mcp.tool(
    name="eng_probe_adapters",
    description="Probe native binary, Python package, and Docker container availability for all registered engineering adapters.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_probe_adapters(
    project_path: str | None = None, backend: str = "auto"
) -> dict[str, Any]:
    if project_path:
        return {"adapters": service(project_path).probe_adapters(backend=backend)}
    return {"adapters": _cached_registry().probe_all(backend=backend)}


@mcp.tool(
    name="eng_validate_workshop",
    description="Validate a portable workshop.yaml capability profile.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_validate_workshop(workshop_path: str) -> dict[str, Any]:
    _, report = core_validate_workshop(workshop_path)
    return report.model_dump(mode="json")


@mcp.tool(
    name="eng_evaluate_workshop",
    description="Dynamically evaluate fabrication DFM, part splitting, electronics assembly, BOM stock selection, Tier C make-vs-buy trade-offs, and verification plans against a workshop.yaml profile.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_evaluate_workshop(
    project_path: str, workshop_path: str, build: bool = False
) -> dict[str, Any]:
    return service(project_path).evaluate_workshop(workshop_path, build=build)


@mcp.tool(
    name="eng_generate_traveler",
    description="Generate a Tier B human-in-the-loop guided measurement traveler from spine.yaml and workshop.yaml.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_generate_traveler(
    project_path: str,
    workshop_path: str,
    node_ids: list[str] | None = None,
) -> dict[str, Any]:
    return service(project_path).generate_traveler(workshop_path, node_ids=node_ids)


@mcp.tool(
    name="eng_ingest_traveler_readings",
    description="Ingest operator-entered Tier B measurement traveler readings into immutable provenance and node verification.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_ingest_traveler_readings(
    project_path: str,
    traveler_id: str,
    readings: list[dict[str, Any]],
    workshop_path: str | None = None,
    update_spine: bool = True,
) -> dict[str, Any]:
    return service(project_path).ingest_traveler_readings(
        traveler_id,
        readings,
        workshop_path=workshop_path,
        update_spine=update_spine,
    )


@mcp.tool(
    name="eng_execute_hardware",
    description="Execute a Tier A hardware/instrument adapter operation; physical actuation requires explicit human approval and safety-limit validation.",
    annotations=_WRITE_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_execute_hardware(
    project_path: str,
    workshop_path: str,
    equipment_id: str,
    operation: str,
    parameters: dict[str, Any] | None = None,
    approval: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return service(project_path).execute_hardware(
        workshop_path,
        equipment_id,
        operation,
        parameters=parameters,
        approval=approval,
    )


@mcp.tool(
    name="eng_list_hardware_drivers",
    description="List pluggable hardware and instrument drivers registered in eng_core.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_list_hardware_drivers(project_path: str) -> dict[str, Any]:
    return {"drivers": service(project_path).list_hardware_drivers()}


@mcp.tool(
    name="eng_cad_mcp_list_tools",
    description="Read-only listing of generic CAD MCP tools for one existing project directory.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_cad_mcp_list_tools(project_path: str) -> dict[str, Any]:
    return service(project_path).cad_mcp_list_tools()


@mcp.tool(
    name="eng_cad_mcp_call_tool",
    description="Write-capable generic CAD MCP tool call using the persistent session scoped to one project directory.",
    annotations=_WRITE_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_cad_mcp_call_tool(
    project_path: str, tool_name: str, arguments: dict[str, Any]
) -> dict[str, Any]:
    return service(project_path).cad_mcp_call_tool(tool_name, arguments)


@mcp.tool(
    name="eng_write_project_file",
    description="Atomically write a UTF-8 electronics, wiring, simulation, or script file below electronics/, wiring/, sim/, kicad/, or scripts/ with optimistic SHA-256 concurrency checks.",
    annotations=_WRITE_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_write_project_file(
    project_path: str,
    path: str,
    content: str,
    expected_sha256: str | None = None,
) -> dict[str, Any]:
    return EngineeringService.write_project_file(
        project_path, path, content, expected_sha256
    )


@mcp.tool(
    name="eng_eda_inspect",
    description="Semantically inspect a KiCad schematic (.kicad_sch) and/or PCB (.kicad_pcb): components, connector pinouts, nets, outline, mounting holes, stackup, and keep-out zones.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_eda_inspect(
    project_path: str,
    schematic: str | None = None,
    pcb: str | None = None,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.eda_inspect(schematic=schematic, pcb=pcb)


@mcp.tool(
    name="eng_eda_search_library",
    description="Search installed KiCad and project-local footprint, symbol, and 3D STEP libraries to find exact Lib:Footprint names.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_eda_search_library(
    project_path: str,
    query: str,
    kind: str = "all",
    limit: int = 20,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.eda_search_library(query, kind=kind, limit=limit)


@mcp.tool(
    name="eng_eda_get_footprint",
    description="Inspect a real KiCad .kicad_mod footprint: exact pad coordinates, drills, pin-1 origin, courtyard bounds, and 3D STEP model orientation.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_eda_get_footprint(
    project_path: str, footprint_id: str
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.eda_get_footprint(footprint_id)


@mcp.tool(
    name="eng_eda_edit",
    description="Apply constraint-safe semantic edits to a KiCad PCB (set_board_outline, place_footprint with edge/shunt constraints, add_mounting_hole, add_keepout_zone, add_design_rule) with optional closed-loop ERC/DRC + 3D sanity verification.",
    annotations=_WRITE_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_eda_edit(
    project_path: str,
    pcb_path: str,
    operations: list[dict[str, Any]],
    verify: bool = True,
    max_diagnostics: int = 25,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.eda_edit(
            pcb_path, operations, verify=verify, max_diagnostics=max_diagnostics
        )


@mcp.tool(
    name="eng_eda_route",
    description="Run obstacle-aware multi-layer PCB autorouting and optional In1.Cu GND copper pour, with optional closed-loop DRC and 3D sanity verification.",
    annotations=_WRITE_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_eda_route(
    project_path: str,
    pcb_path: str,
    add_pours: bool = True,
    verify: bool = True,
    max_diagnostics: int = 25,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.eda_route(
            pcb_path,
            add_pours=add_pours,
            verify=verify,
            max_diagnostics=max_diagnostics,
        )


@mcp.tool(
    name="eng_eda_check_3d",
    description="Run automated 3D physical sanity checks on a KiCad PCB (edge-mount connector outward direction, 3D component body collisions, Z-height cavity clearance).",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_eda_check_3d(
    project_path: str,
    pcb_path: str,
    max_z_mm: float | None = None,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.eda_check_3d(pcb_path, max_z_mm=max_z_mm)


@mcp.tool(
    name="eng_eda_render_preview",
    description="Render top-assembly, bottom-assembly, and copper-stack SVG/PNG previews of a KiCad PCB for visual self-inspection.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_eda_render_preview(
    project_path: str,
    pcb_path: str,
    output_dir: str = "runs/eda-preview",
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.eda_render_preview(pcb_path, output_dir=output_dir)


@mcp.tool(
    name="eng_build_electronics",
    description="Compile a declarative YAML/JSON electronics spec (supporting semantic edge/relative_to/shunt placement) into KiCad .kicad_sch, .kicad_pcb, project-local libraries, SPICE .cir, and BOM CSV, with optional closed-loop ERC/DRC + 3D sanity verification.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_build_electronics(
    project_path: str,
    spec_path: str,
    output_dir: str = "electronics",
    verify: bool = True,
    max_diagnostics: int = 25,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.build_electronics(
            spec_path,
            output_dir=output_dir,
            verify=verify,
            max_diagnostics=max_diagnostics,
        )


@mcp.tool(
    name="eng_history",
    description="List immutable design revision history for an engineering project.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_history(
    project_path: str, ref: str = "HEAD", limit: int = 50
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.history(ref=ref, limit=limit)


@mcp.tool(
    name="eng_diff",
    description="Diff two design revisions (branches, tags, or revision IDs) at per-node granularity.",
    annotations=_READ_ONLY,
)
@_format_mcp_errors
def eng_diff(project_path: str, from_ref: str, to_ref: str = "HEAD") -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.diff(from_ref, to_ref=to_ref)


@mcp.tool(
    name="eng_branch",
    description="List branches/tags (when name is omitted) or create a new design branch from a ref.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_branch(
    project_path: str, name: str | None = None, from_ref: str = "HEAD"
) -> dict[str, Any]:
    with service(project_path) as svc:
        if name is None:
            return svc.list_refs()
        return svc.create_branch(name, from_ref=from_ref)


@mcp.tool(
    name="eng_checkout",
    description="Switch project HEAD to a branch, tag, or revision ID and refresh spine.yaml.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_checkout(project_path: str, ref: str) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.checkout(ref)


@mcp.tool(
    name="eng_rollback",
    description="Non-destructively commit a new revision restoring the design tree from an earlier ref.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_rollback(
    project_path: str,
    to_ref: str,
    author: str = "user",
    message: str | None = None,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.rollback(to_ref, author=author, message=message)


@mcp.tool(
    name="eng_export_yaml",
    description="Export a deterministic spine.yaml (and optional requirements.yaml) snapshot from the SQLite store.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_export_yaml(
    project_path: str,
    ref: str = "HEAD",
    include_verification: bool = False,
    write_requirements: bool = True,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.export_yaml(
            ref=ref,
            include_verification=include_verification,
            write_requirements=write_requirements,
        )


@mcp.tool(
    name="eng_import_yaml",
    description="Import spine.yaml into the SQLite revision store (no-op if design hash is unchanged).",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_import_yaml(
    project_path: str,
    path: str | None = None,
    author: str = "import",
    message: str = "Import from spine.yaml",
    branch: str | None = None,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.import_yaml(
            path=path,
            author=author,
            message=message,
            branch=branch,
        )


@mcp.tool(
    name="eng_fea_preflight",
    description="Build/mesh (cached) and validate declarative FEA selectors, mesh connectivity, and constrained DOFs before running CalculiX.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_fea_preflight(
    project_path: str,
    static_case: dict[str, Any],
    step_file: str | None = None,
    mesh_size_mm: float = 15.0,
    element_order: int = 1,
    parts: list[str] | None = None,
    force_build: bool = False,
    force_mesh: bool = False,
    backend: str = "auto",
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.fea_preflight(
            static_case=static_case,
            step_file=step_file,
            mesh_size_mm=mesh_size_mm,
            element_order=element_order,
            parts=parts,
            force_build=force_build,
            force_mesh=force_mesh,
            backend=backend,
        )


@mcp.tool(
    name="eng_fea_run",
    description="Run one-shot declarative FEA (cached CAD build -> Gmsh mesh -> preflight -> CalculiX static/modal/buckling solve) with material lookup, optional mesh convergence check, drop-impact helper, and viewer fea-field.json export.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_fea_run(
    project_path: str,
    static_case: dict[str, Any],
    material: str | dict[str, Any] = "s235jr",
    analysis_type: str = "static",
    case_label: str | None = None,
    required_safety_factor: float = 1.5,
    step_file: str | None = None,
    mesh_size_mm: float = 15.0,
    element_order: int = 1,
    parts: list[str] | None = None,
    featured: bool = True,
    case_key: str | None = None,
    force_build: bool = False,
    force_mesh: bool = False,
    check_convergence: bool = False,
    num_modes: int = 5,
    backend: str = "auto",
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.fea_run(
            static_case=static_case,
            material=material,
            analysis_type=analysis_type,
            case_label=case_label,
            required_safety_factor=required_safety_factor,
            step_file=step_file,
            mesh_size_mm=mesh_size_mm,
            element_order=element_order,
            parts=parts,
            featured=featured,
            case_key=case_key,
            force_build=force_build,
            force_mesh=force_mesh,
            check_convergence=check_convergence,
            num_modes=num_modes,
            backend=backend,
        )


@mcp.tool(
    name="eng_fea_sweep",
    description="Run multiple declarative FEA load cases over a single cached CAD build and Gmsh mesh, returning a comparison matrix and worst-case summary.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_fea_sweep(
    project_path: str,
    base_static_case: dict[str, Any],
    cases: list[dict[str, Any]],
    material: str | dict[str, Any] = "s235jr",
    required_safety_factor: float = 1.5,
    step_file: str | None = None,
    mesh_size_mm: float = 15.0,
    element_order: int = 1,
    parts: list[str] | None = None,
    featured: bool = True,
    case_key: str | None = None,
    force_build: bool = False,
    force_mesh: bool = False,
    backend: str = "auto",
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.fea_sweep(
            base_static_case=base_static_case,
            cases=cases,
            material=material,
            required_safety_factor=required_safety_factor,
            step_file=step_file,
            mesh_size_mm=mesh_size_mm,
            element_order=element_order,
            parts=parts,
            featured=featured,
            case_key=case_key,
            force_build=force_build,
            force_mesh=force_mesh,
            backend=backend,
        )


@mcp.tool(
    name="eng_cad_build",
    description="Build a project's parametric CAD script via headless SolidCraft with optional parameter overrides, exporting GLB and STEP artifacts and optionally persisting overrides to spine.yaml.",
    annotations=_WRITE_NON_DESTRUCTIVE,
)
@_format_mcp_errors
def eng_cad_build(
    project_path: str,
    param_overrides: dict[str, Any] | None = None,
    save_to_spine: bool = False,
    export_glb: bool = True,
    export_step: bool = True,
) -> dict[str, Any]:
    with service(project_path) as svc:
        return svc.cad_build(
            param_overrides=param_overrides,
            save_to_spine=save_to_spine,
            export_glb=export_glb,
            export_step=export_step,
        )


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
