"""Application use cases for project inspection, builds, solver runs, workshops, and hardware."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import tempfile
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

import yaml

from .adapters.base import (
    AdapterContext,
    AdapterError,
    AdapterRegistry,
    external_source_hashes_for,
    source_paths_for,
)
from .adapters.cad_build_adapter import SubprocessCadBuildAdapter
from .adapters.registry import default_registry
from .adapters.solidcraft_adapter import SolidCraftBuildAdapter
from .cad_mcp import CadMcpSessionPool, default_cad_mcp_pool
from .exporters import export_gltf, export_usda
from .geometry import BuiltNode
from .hardware.base import (
    HardwareDriverRegistry,
    HardwareError,
    HardwareExecutionContext,
    HumanApproval,
)
from .hardware.drivers import default_hardware_registry
from .hardware.traveler import (
    MeasurementTraveler,
    TravelerReading,
    evaluate_traveler_readings,
)
from .hardware.traveler import generate_traveler as build_measurement_traveler
from .models import (
    Artifact,
    Node,
    RequirementResult,
    RunStatus,
    RunType,
    SolverRun,
    Spine,
    ValidationReport,
    Verification,
    VerificationStatus,
)
from .eda import (
    build_electronics as core_build_electronics,
    eda_edit as core_eda_edit,
    eda_inspect as core_eda_inspect,
)
from .fea import (
    preflight_fea as core_preflight_fea,
    run_fea as core_run_fea,
    run_fea_sweep as core_run_fea_sweep,
)
from .eda_3d_check import check_pcb_3d_sanity as core_check_pcb_3d_sanity
from .kicad_library import (
    get_footprint_info as core_get_footprint_info,
    search_library as core_search_library,
)
from .router import (
    render_pcb_preview as core_render_pcb_preview,
    route_pcb as core_route_pcb,
)
from .project_files import create_project as core_create_project
from .project_files import write_project_file as core_write_project_file
from .project_files import write_source as core_write_source
from .spine import (
    find_node,
    requirement_rows,
    sha256_bytes,
    sha256_file,
    source_scripts,
    validate_project,
    validate_spine,
    walk_nodes,
    write_spine,
)
from .sqlite_store import SqliteProjectStore
from .store import ProjectStore
from .verification import summarize_status
from .workshop import FabricationCapability, InstrumentCapability, WorkshopProfile
from .workshop import validate_workshop as load_and_validate_workshop


@dataclass
class BuildOutcome:
    spine: Spine
    run: SolverRun
    built: BuiltNode
    artifact_dir: Path


def _strip_verification(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            k: _strip_verification(v) for k, v in value.items() if k != "verification"
        }
    if isinstance(value, list):
        return [_strip_verification(item) for item in value]
    return value


def _design_hash(spine: Spine) -> str:
    payload = _strip_verification(spine.model_dump(mode="json", exclude_none=True))
    return sha256_bytes(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    )


def cad_build(
    project_path: str | Path,
    param_overrides: dict[str, Any] | None = None,
    save_to_spine: bool = False,
    export_glb: bool = True,
    export_step: bool = True,
) -> dict[str, Any]:
    """Convenience helper wrapping EngineeringService(project_path).cad_build(...)."""
    with EngineeringService(project_path) as svc:
        return svc.cad_build(
            param_overrides=param_overrides,
            save_to_spine=save_to_spine,
            export_glb=export_glb,
            export_step=export_step,
        )


class EngineeringService:
    """The only Python entry point that mutates an engineering project."""

    def __init__(
        self,
        project_dir: str | Path,
        registry: AdapterRegistry | None = None,
        cad_build: SubprocessCadBuildAdapter | None = None,
        hardware_registry: HardwareDriverRegistry | None = None,
        cad_mcp_pool: CadMcpSessionPool | None = None,
        *,
        store: ProjectStore | None = None,
        auto_export_yaml: bool = True,
    ) -> None:
        self._cad_project_source = Path(project_dir).expanduser().absolute()
        self.project_dir = Path(project_dir).expanduser().resolve()
        self.registry = registry or default_registry()
        self.cad_build = cad_build or SolidCraftBuildAdapter()
        self.cad_build._service = self
        self.hardware_registry = hardware_registry or default_hardware_registry()
        self._cad_mcp_pool = cad_mcp_pool or default_cad_mcp_pool
        self._store: ProjectStore | None = store
        self._owns_store: bool = False
        self._auto_export_yaml: bool = auto_export_yaml

    def __enter__(self) -> EngineeringService:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        if self._store is not None and self._owns_store:
            self._store.close()
            self._store = None
            self._owns_store = False

    def _ensure_store(self) -> ProjectStore | None:
        """Open or auto-bootstrap .engbench/project.db and sync external YAML edits."""
        db_file = self.project_dir / ".engbench" / "project.db"
        yaml_file = self.project_dir / "spine.yaml"

        if self._store is None:
            if db_file.is_file():
                self._store = SqliteProjectStore(self.project_dir)
                self._owns_store = True
            elif yaml_file.is_file():
                try:
                    raw = yaml.safe_load(yaml_file.read_text(encoding="utf-8"))
                    if not isinstance(raw, dict):
                        return None
                    Spine.model_validate(raw)
                except Exception:
                    return None
                store = SqliteProjectStore(self.project_dir)
                try:
                    store.migrate_from_yaml(import_runs=True)
                except Exception:
                    store.close()
                    return None
                self._store = store
                self._owns_store = True
            else:
                return None

        if isinstance(self._store, SqliteProjectStore) and yaml_file.is_file():
            try:
                current_sha = sha256_file(yaml_file)
                if current_sha != self._store.last_exported_spine_sha256():
                    self._store.import_yaml(
                        yaml_file,
                        author="external",
                        message="Synced external spine.yaml edit",
                    )
            except Exception:
                pass
        return self._store

    def _require_store(self) -> ProjectStore:
        store = self._ensure_store()
        if store is None:
            raise ValueError(
                f"No initialized engineering project at {self.project_dir} "
                "(missing .engbench/project.db and spine.yaml)"
            )
        return store

    def _load_and_validate(self) -> tuple[Spine | None, ValidationReport]:
        store = self._ensure_store()
        if store is not None:
            try:
                _, head_rev = store.head()
                spine = store.load_spine("HEAD", hydrate_verification=True)
                report = validate_spine(spine, self.project_dir, head_rev.design_hash)
                return spine, report
            except Exception:
                pass
        return validate_project(self.project_dir)

    def cad_mcp_list_tools(self) -> dict[str, Any]:
        """List tools on the persistent generic CAD MCP session for this project."""
        return self._cad_mcp_pool.list_tools(self._cad_project_source)

    def cad_mcp_call_tool(
        self, tool_name: str, arguments: dict[str, Any]
    ) -> dict[str, Any]:
        """Call a tool on the persistent generic CAD MCP session for this project."""
        if not isinstance(tool_name, str) or not tool_name.strip():
            raise ValueError("CAD MCP tool_name must be a nonempty string")
        if not isinstance(arguments, dict):
            raise ValueError("CAD MCP arguments must be an object")
        return self._cad_mcp_pool.call_tool(
            self._cad_project_source, tool_name, arguments
        )

    def cad_mcp_session_status(self) -> dict[str, Any]:
        """Return warm CAD MCP session status for this project without starting one."""
        return self._cad_mcp_pool.session_status(self._cad_project_source)

    def cad_mcp_export_preview(
        self,
        *,
        output_path: str | Path | None = None,
        quality: str = "fine",
    ) -> dict[str, Any]:
        """Export a live GLB preview from the project's warm CAD MCP session."""
        return self._cad_mcp_pool.export_preview(
            self._cad_project_source, output_path=output_path, quality=quality
        )

    def cad_mcp_run_python(
        self,
        *,
        code: str | None = None,
        script_path: str | Path | None = None,
        entrypoint: str = "build",
        parameters: dict[str, Any] | None = None,
        reset_design: bool = False,
        design_name: str = "interactive",
        export_preview: bool = False,
        preview_path: str | Path | None = None,
        preview_quality: str = "fine",
    ) -> dict[str, Any]:
        """Execute a Python SolidCraft script against this project's warm CAD session."""
        return self._cad_mcp_pool.run_python(
            self._cad_project_source,
            code=code,
            script_path=script_path,
            entrypoint=entrypoint,
            parameters=parameters,
            reset_design=reset_design,
            design_name=design_name,
            export_preview=export_preview,
            preview_path=preview_path,
            preview_quality=preview_quality,
        )

    def close_cad_mcp(self) -> None:
        """Explicitly close this project's persistent generic CAD MCP session."""
        self._cad_mcp_pool.close(self._cad_project_source)

    def _now(self) -> datetime:
        return datetime.now(UTC)

    def _spine_hash(self) -> str:
        yaml_file = self.project_dir / "spine.yaml"
        if yaml_file.is_file():
            return sha256_file(yaml_file)
        store = self._ensure_store()
        if store is not None:
            _, rev = store.head()
            return rev.design_hash
        return sha256_file(yaml_file)

    def _source_hashes(
        self, spine: Spine, parameters: dict[str, Any] | None = None
    ) -> dict[str, str]:
        hashes: dict[str, str] = {}
        relatives = {relative for _, relative in source_scripts(spine)}
        for name in self.registry.names():
            adapter = self.registry.get(name)
            relatives.update(
                source_paths_for(adapter, spine, self.project_dir, parameters)
            )
            hashes.update(
                external_source_hashes_for(adapter, spine, self.project_dir, parameters)
            )
        for relative in sorted(relatives):
            path = (self.project_dir / relative).resolve()
            try:
                path.relative_to(self.project_dir)
            except ValueError:
                continue
            if path.is_file():
                hashes[relative] = sha256_file(path)
        return hashes

    def _run_dir(self, run_id: str) -> Path:
        if not run_id or run_id in {".", ".."} or Path(run_id).name != run_id:
            raise ValueError("Invalid run id")
        runs_root = (self.project_dir / "runs").resolve()
        candidate = (runs_root / run_id).resolve()
        if candidate.parent != runs_root:
            raise ValueError("Invalid run id")
        return candidate

    def _write_run(self, run: SolverRun) -> None:
        run_dir = self._run_dir(run.run_id)
        run_dir.mkdir(parents=True, exist_ok=True)
        target = run_dir / "run.json"
        payload = (
            json.dumps(run.model_dump(mode="json", exclude_none=True), indent=2) + "\n"
        ).encode("utf-8")
        descriptor, temporary_name = tempfile.mkstemp(
            prefix=".run.json.",
            suffix=".tmp",
            dir=run_dir,
        )
        temporary = Path(temporary_name)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                descriptor = -1
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, target)
        except Exception:
            if descriptor >= 0:
                os.close(descriptor)
            temporary.unlink(missing_ok=True)
            raise

        store = self._ensure_store()
        if store is not None:
            try:
                for artifact in (*run.inputs, *run.outputs):
                    candidate = (self.project_dir / artifact.path).resolve()
                    try:
                        candidate.relative_to(self.project_dir)
                    except ValueError:
                        continue
                    if candidate.is_file():
                        store.put_blob(
                            candidate,
                            logical_path=artifact.path,
                            role=artifact.role,
                            media_type=artifact.media_type,
                        )
                _, head_rev = store.head()
                store.save_run(run, revision_id=head_rev.revision_id)
            except Exception:
                pass

    def _new_run(
        self,
        spine: Spine,
        run_type: RunType,
        adapter: str,
        version: str,
        *,
        workshop_sha256: str | None = None,
        parameters: dict[str, Any] | None = None,
    ) -> SolverRun:
        run_id = self._now().strftime("%Y%m%dT%H%M%S%fZ") + "-" + uuid4().hex[:8]
        recorded_parameters = (
            json.loads(
                json.dumps(parameters, default=str, sort_keys=True, allow_nan=False)
            )
            if parameters is not None
            else None
        )
        run = SolverRun(
            run_id=run_id,
            run_type=run_type,
            adapter=adapter,
            adapter_version=version,
            status=RunStatus.RUNNING,
            started_at=self._now(),
            project=spine.project.name,
            spine_sha256=self._spine_hash(),
            workshop_sha256=workshop_sha256,
            source_hashes=self._source_hashes(spine, parameters),
            metadata={
                "design_sha256": _design_hash(spine),
                **(
                    {"source_parameters": recorded_parameters}
                    if recorded_parameters is not None
                    else {}
                ),
            },
        )
        self._write_run(run)
        return run

    def _artifact(self, path: Path, role: str, media_type: str) -> Artifact:
        return Artifact(
            path=path.resolve().relative_to(self.project_dir).as_posix(),
            sha256=sha256_file(path),
            media_type=media_type,
            role=role,
        )

    def _fail(self, run: SolverRun, error: Exception) -> None:
        run.status = RunStatus.FAILED
        run.error = str(error)
        rust_provenance = getattr(error, "rust_provenance", None)
        if isinstance(rust_provenance, dict):
            run.metadata = {**run.metadata, **rust_provenance}
        nested_results = getattr(error, "nested_results", None)
        if isinstance(nested_results, list):
            run.metadata["nested_results"] = nested_results
        run.finished_at = self._now()
        self._write_run(run)

    # Static wrappers preserve the supplied root long enough to reject symlinks.
    @staticmethod
    def create_project(
        project_path: str | Path,
        name: str,
        description: str | None = None,
    ) -> dict[str, Any]:
        return core_create_project(project_path, name, description)

    @staticmethod
    def write_source(
        project_path: str | Path,
        path: str,
        content: str,
        expected_sha256: str | None = None,
    ) -> dict[str, Any]:
        return core_write_source(project_path, path, content, expected_sha256)

    @staticmethod
    def write_project_file(
        project_path: str | Path,
        path: str,
        content: str,
        expected_sha256: str | None = None,
    ) -> dict[str, Any]:
        return core_write_project_file(project_path, path, content, expected_sha256)

    def eda_inspect(
        self,
        *,
        schematic: str | None = None,
        pcb: str | None = None,
    ) -> dict[str, Any]:
        return core_eda_inspect(self.project_dir, schematic=schematic, pcb=pcb)

    def eda_search_library(
        self, query: str, *, kind: str = "all", limit: int = 20
    ) -> dict[str, Any]:
        return core_search_library(self.project_dir, query, kind=kind, limit=limit)

    def eda_get_footprint(self, footprint_id: str) -> dict[str, Any]:
        return core_get_footprint_info(self.project_dir, footprint_id)

    def eda_check_3d(
        self, pcb_path: str, *, max_z_mm: float | None = None
    ) -> dict[str, Any]:
        return core_check_pcb_3d_sanity(self.project_dir, pcb_path, max_z_mm=max_z_mm)

    def eda_render_preview(
        self, pcb_path: str, *, output_dir: str = "runs/eda-preview"
    ) -> dict[str, Any]:
        return core_render_pcb_preview(
            self.project_dir, pcb_path, output_dir=output_dir
        )

    def _run_eda_verification(
        self,
        *,
        schematic: str | None = None,
        pcb: str | None = None,
        max_diagnostics: int = 25,
    ) -> dict[str, Any]:
        verification: dict[str, Any] = {}
        if pcb:
            verification["sanity_3d"] = core_check_pcb_3d_sanity(self.project_dir, pcb)
        tasks: list[str] = []
        if schematic:
            tasks.append("erc")
        if pcb:
            tasks.append("drc")
        if tasks:
            try:
                run_res = self.run(
                    "pcb_design",
                    parameters={
                        **({"schematic": schematic} if schematic else {}),
                        **({"pcb": pcb} if pcb else {}),
                        "tasks": tasks,
                        "max_diagnostics": max_diagnostics,
                    },
                )
                verification["pcb_design_run_id"] = run_res.get("run_id")
                verification["metrics"] = run_res.get("metrics")
                meta = run_res.get("metadata") or {}
                verification["diagnostics_total"] = meta.get("diagnostics_total", 0)
                verification["diagnostics_by_type"] = meta.get("diagnostics_by_type", {})
                verification["diagnostics"] = meta.get("diagnostics", [])
            except Exception as exc:
                verification["kicad_error"] = str(exc)
        return verification

    def eda_edit(
        self,
        pcb_path: str,
        operations: list[dict[str, Any]],
        *,
        verify: bool = False,
        max_diagnostics: int = 25,
    ) -> dict[str, Any]:
        result = core_eda_edit(self.project_dir, pcb_path, operations)
        if verify:
            result["verification"] = self._run_eda_verification(
                pcb=result["pcb"], max_diagnostics=max_diagnostics
            )
        return result

    def eda_route(
        self,
        pcb_path: str,
        *,
        add_pours: bool = True,
        verify: bool = False,
        max_diagnostics: int = 25,
    ) -> dict[str, Any]:
        result = core_route_pcb(self.project_dir, pcb_path, add_pours=add_pours)
        if verify:
            result["verification"] = self._run_eda_verification(
                pcb=result["pcb"], max_diagnostics=max_diagnostics
            )
        return result

    def build_electronics(
        self,
        spec_path: str,
        *,
        output_dir: str = "electronics",
        verify: bool = False,
        max_diagnostics: int = 25,
    ) -> dict[str, Any]:
        result = core_build_electronics(
            self.project_dir, spec_path, output_dir=output_dir
        )
        if verify:
            result["verification"] = self._run_eda_verification(
                schematic=result["outputs"]["schematic"]["path"],
                pcb=result["outputs"]["pcb"]["path"],
                max_diagnostics=max_diagnostics,
            )
        return result

    def inspect_electronics(self) -> dict[str, Any]:
        """Unified cross-domain electronics snapshot (PCB, ERC/DRC, 3D sanity, wiring, RF, SPICE, antenna, traveler)."""
        snapshot: dict[str, Any] = {"project_path": str(self.project_dir)}
        pcbs = sorted(self.project_dir.rglob("*.kicad_pcb"))
        pcbs = [p for p in pcbs if "runs" not in p.parts]
        if pcbs:
            rel_pcb = pcbs[0].relative_to(self.project_dir).as_posix()
            snapshot["pcb"] = core_eda_inspect(self.project_dir, pcb=rel_pcb).get("pcb")
            snapshot["sanity_3d"] = core_check_pcb_3d_sanity(self.project_dir, rel_pcb)

        runs_dir = self.project_dir / "runs"
        if runs_dir.is_dir():
            for rdir in sorted(runs_dir.iterdir(), reverse=True):
                if not rdir.is_dir():
                    continue
                if "diagnostics" not in snapshot and (rdir / "kicad-report.json").is_file():
                    snapshot["diagnostics"] = json.loads((rdir / "kicad-report.json").read_text(encoding="utf-8"))
                if "wiring" not in snapshot and (rdir / "harness-report.json").is_file():
                    snapshot["wiring"] = json.loads((rdir / "harness-report.json").read_text(encoding="utf-8"))
                if "spice" not in snapshot and (rdir / "spice-report.json").is_file():
                    snapshot["spice"] = json.loads((rdir / "spice-report.json").read_text(encoding="utf-8"))
                if "traveler" not in snapshot and (rdir / "traveler.json").is_file():
                    snapshot["traveler"] = json.loads((rdir / "traveler.json").read_text(encoding="utf-8"))
                rj = rdir / "run.json"
                if rj.is_file():
                    try:
                        rdata = json.loads(rj.read_text(encoding="utf-8"))
                    except json.JSONDecodeError:
                        rdata = {}
                    if rdata.get("adapter") == "rf_network" and "rf" not in snapshot:
                        snapshot["rf"] = rdata.get("metrics")
                    if rdata.get("adapter") == "antenna_analysis" and "antenna" not in snapshot:
                        snapshot["antenna"] = rdata.get("metrics")
        return snapshot

    def validate(self) -> ValidationReport:
        _, report = validate_project(self.project_dir)
        return report

    def validate_workshop(self, workshop_path: str | Path) -> dict[str, Any]:
        _, report = load_and_validate_workshop(workshop_path)
        return report.model_dump(mode="json")

    def _require_workshop(
        self, workshop_path: str | Path
    ) -> tuple[WorkshopProfile, Path, str]:
        resolved = Path(workshop_path).expanduser().resolve()
        profile, report = load_and_validate_workshop(resolved)
        if profile is None or not report.valid:
            raise ValueError(
                "Workshop validation failed: "
                + json.dumps(report.model_dump(mode="json"))
            )
        return profile, resolved, report.workshop_sha256

    def _read_run(self, run_id: str) -> SolverRun:
        path = self._run_dir(run_id) / "run.json"
        if not path.is_file():
            raise ValueError(
                f"Unknown run {run_id!r} (no run.json found); call eng_inspect to list available runs."
            )
        return SolverRun.model_validate(json.loads(path.read_text(encoding="utf-8")))

    def _run_summaries(
        self,
        spine_hash: str,
        source_hashes: dict[str, str],
        design_hash: str | None = None,
        current_spine: Spine | None = None,
    ) -> list[dict[str, Any]]:
        runs_dir = self.project_dir / "runs"
        if not runs_dir.is_dir():
            return []
        summaries = []
        for path in sorted(runs_dir.glob("*/run.json"), reverse=True):
            try:
                run = SolverRun.model_validate(
                    json.loads(path.read_text(encoding="utf-8"))
                )
                recorded_design = run.metadata.get("design_sha256")
                if design_hash and isinstance(recorded_design, str):
                    spine_changed = recorded_design != design_hash
                else:
                    spine_changed = run.spine_sha256 != spine_hash
                rust_issues: list[str] = []
                provenance_issues: list[str] = []
                expected_source_hashes = source_hashes
                if current_spine is not None and "source_parameters" in run.metadata:
                    recorded_parameters = run.metadata["source_parameters"]
                    if not isinstance(recorded_parameters, dict):
                        provenance_issues.append(
                            "Recorded source parameters are invalid"
                        )
                    else:
                        try:
                            expected_source_hashes = self._source_hashes(
                                current_spine, recorded_parameters
                            )
                        except Exception as exc:
                            provenance_issues.append(
                                f"Current source hash failed: {exc}"
                            )
                for artifact in run.inputs:
                    try:
                        input_path = (self.project_dir / artifact.path).resolve()
                        input_path.relative_to(self.project_dir)
                        if not input_path.is_file():
                            provenance_issues.append(
                                f"Run input is missing: {artifact.path}"
                            )
                            break
                        if sha256_file(input_path) != artifact.sha256:
                            provenance_issues.append(
                                f"Run input changed: {artifact.path}"
                            )
                            break
                    except (OSError, ValueError) as exc:
                        provenance_issues.append(
                            f"Run input {artifact.path} is unsafe: {exc}"
                        )
                        break
                provenance_issue = "; ".join(provenance_issues) or None

                def check_rust_provenance(
                    metadata: Any,
                    adapter_name: str,
                    prefix: str,
                    depth: int = 0,
                    issues: list[str] = rust_issues,
                ) -> None:
                    if not isinstance(metadata, dict):
                        return
                    if depth > 32:
                        issues.append(f"{prefix}nested Rust provenance is too deep")
                        return
                    if metadata.get("engine") == "rust":
                        try:
                            rust_adapter = self.registry.get(adapter_name)
                            provenance_check = getattr(
                                rust_adapter, "rust_provenance_issue", None
                            )
                            if callable(provenance_check):
                                issue = provenance_check(
                                    metadata,
                                    project_dir=self.project_dir,
                                    current_spine=current_spine,
                                )
                                if issue:
                                    issues.append(f"{prefix}{issue}")
                            else:
                                issues.append(
                                    f"{prefix}Rust provenance check is unavailable"
                                )
                        except Exception as exc:
                            # Unknown public names and broken routers must not
                            # make inspection crash or hide the stale run.
                            issues.append(
                                f"{prefix}Rust provenance check failed: {exc}"
                            )
                    nested = metadata.get("nested_results", [])
                    if isinstance(nested, list):
                        for index, child in enumerate(nested):
                            if not isinstance(child, dict):
                                issues.append(
                                    f"{prefix}nested result {index} is invalid"
                                )
                                continue
                            child_metadata = child.get("metadata")
                            if not isinstance(child_metadata, dict):
                                issues.append(
                                    f"{prefix}nested result {index} has no metadata"
                                )
                                continue
                            child_adapter = child.get("adapter", adapter_name)
                            child_prefix = f"{prefix}{child.get('run_dir', index)}: "
                            check_rust_provenance(
                                child_metadata,
                                str(child_adapter),
                                child_prefix,
                                depth + 1,
                                issues,
                            )

                check_rust_provenance(run.metadata, run.adapter, "")
                rust_issue = "; ".join(rust_issues) if rust_issues else None
                summaries.append(
                    {
                        "run_id": run.run_id,
                        "run_type": run.run_type.value,
                        "adapter": run.adapter,
                        "status": run.status.value,
                        "verification_status": run.verification_status.value,
                        "spine_sha256": run.spine_sha256,
                        **(
                            {"workshop_sha256": run.workshop_sha256}
                            if run.workshop_sha256
                            else {}
                        ),
                        "created_at": run.created_at.isoformat(),
                        "stale": (
                            spine_changed
                            or run.source_hashes != expected_source_hashes
                            or rust_issue is not None
                            or provenance_issue is not None
                        ),
                        **({"rust_provenance_issue": rust_issue} if rust_issue else {}),
                        **(
                            {"provenance_issue": provenance_issue}
                            if provenance_issue
                            else {}
                        ),
                        **({"error": run.error} if run.error else {}),
                    }
                )
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                summaries.append(
                    {
                        "run_id": path.parent.name,
                        "status": "error",
                        "error": f"Unreadable run.json: {exc}",
                    }
                )
        return summaries

    def inspect(self) -> dict[str, Any]:
        spine, report = self._load_and_validate()
        if spine:
            try:
                source_hashes = self._source_hashes(spine)
            except Exception:
                source_hashes = {}
        else:
            source_hashes = {}
        design_hash = _design_hash(spine) if spine else None
        runs = self._run_summaries(
            report.spine_sha256, source_hashes, design_hash, current_spine=spine
        )
        latest_build = next(
            (run for run in runs if run.get("run_type") == RunType.BUILD.value), None
        )
        latest_solver = next(
            (run for run in runs if run.get("run_type") != RunType.BUILD.value), None
        )
        artifacts_dir = self.project_dir / "artifacts" / "latest"
        artifacts = []
        if artifacts_dir.is_dir():
            artifacts = sorted(
                path.relative_to(self.project_dir).as_posix()
                for path in artifacts_dir.rglob("*")
                if path.is_file()
            )
        versioning: dict[str, Any] = {}
        store = self._ensure_store()
        if store is not None:
            try:
                head_ref, head_rev = store.head()
                node_verif = store.verification_state(head_rev.revision_id)
                versioning = {
                    "head_ref": head_ref,
                    "revision_id": head_rev.revision_id,
                    "design_hash": head_rev.design_hash,
                    "node_verification": {
                        nid: state.model_dump(mode="json")
                        for nid, state in node_verif.items()
                    },
                }
            except Exception:
                pass
        return {
            "project": spine.project.model_dump(mode="json")
            if spine
            else {"name": self.project_dir.name},
            "spine": spine.model_dump(mode="json", exclude_none=True)
            if spine
            else None,
            "validation": report.model_dump(mode="json"),
            "runs": runs,
            "latest_build": latest_build,
            "latest_solver": latest_solver,
            "stale": any(
                run.get("stale", False) for run in (latest_build, latest_solver) if run
            ),
            "artifacts": artifacts,
            "adapters": self.registry.names(),
            "hardware_drivers": self.hardware_registry.names(),
            **versioning,
        }

    def _build_node(self, node: Node, spine: Spine, run: SolverRun) -> BuiltNode:
        run_dir = self._run_dir(run.run_id)
        children = [self._build_node(child, spine, run) for child in node.children]
        if node.source is not None:
            own = self.cad_build.build_node(node, self.project_dir, run_dir)
            if not children:
                return own
            # A source node owns local geometry; children remain separate bodies.
            assembled = self.cad_build.assemble_node(
                node, children, self.project_dir, run_dir, own=own
            )
            return BuiltNode(
                node=node,
                step_path=assembled.step_path,
                geometry=own.geometry,
                children=children,
            )
        if children:
            return self.cad_build.assemble_node(
                node, children, self.project_dir, run_dir
            )
        if node.kind.value == "part":
            raise AdapterError(f"Part {node.id!r} needs a generative source")
        return BuiltNode(node=node, children=[])

    def _copy_step_artifacts(
        self, built: BuiltNode, artifact_dir: Path
    ) -> list[Artifact]:
        artifacts: list[Artifact] = []
        if built.step_path is not None:
            destination = artifact_dir / f"{built.node.id}.step"
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(built.step_path, destination)
            built.step_path = destination
            artifacts.append(
                self._artifact(destination, "step-ap242", "application/step")
            )
        if built.native_path is not None and built.native_path.is_file():
            native_dest = artifact_dir / f"{built.node.id}{built.native_path.suffix}"
            native_dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(built.native_path, native_dest)
            built.native_path = native_dest
            artifacts.append(
                self._artifact(native_dest, "cad-native", "application/octet-stream")
            )
        for child in built.children:
            artifacts.extend(self._copy_step_artifacts(child, artifact_dir))
        return artifacts

    def _write_requirements_view(
        self,
        spine: Spine,
        path: Path,
        results: list[RequirementResult] | None = None,
    ) -> None:
        rows = requirement_rows(spine)
        if results:
            by_id = {result.requirement_id: result for result in results}
            for row in rows:
                result = by_id.get(str(row["id"]))
                if result is not None:
                    row["result"] = result.model_dump(mode="json", exclude_none=True)
        content = "# Generated from spine.yaml; do not edit this review view.\n"
        content += yaml.safe_dump(
            {"schema_version": 1, "source": "spine.yaml", "requirements": rows},
            sort_keys=False,
        )
        path.write_text(content, encoding="utf-8")

    def _build(self) -> BuildOutcome:
        spine, report = validate_project(self.project_dir)
        if spine is None or not report.valid:
            raise ValueError(
                "Spine validation failed: " + json.dumps(report.model_dump(mode="json"))
            )
        run = self._new_run(
            spine, RunType.BUILD, self.cad_build.name, self.cad_build.version
        )
        run.metadata["cad_implementation"] = self.cad_build.implementation_name
        self._write_run(run)
        if hasattr(self.cad_build, "reset_run_metadata"):
            self.cad_build.reset_run_metadata()
        elif hasattr(self.cad_build, "run_metadata"):
            self.cad_build.run_metadata = {}
        try:
            built = self._build_node(spine.root, spine, run)
            artifact_dir = self.project_dir / "artifacts" / run.run_id
            artifact_dir.mkdir(parents=True, exist_ok=True)
            artifacts = self._copy_step_artifacts(built, artifact_dir)
            geometry = built.world_geometry()
            if geometry is not None:
                mesh_path = artifact_dir / f"{spine.root.id}.mesh.json"
                geometry.write(mesh_path)
                artifacts.append(
                    self._artifact(mesh_path, "geometry-exchange", "application/json")
                )
            usda_path = artifact_dir / f"{spine.root.id}.usda"
            export_usda(
                built, usda_path, run_id=run.run_id, spine_sha256=run.spine_sha256
            )
            artifacts.append(
                self._artifact(usda_path, "openusd-usphysics", "text/usda")
            )
            gltf_path = artifact_dir / f"{spine.root.id}.gltf"
            export_gltf(
                built, gltf_path, run_id=run.run_id, spine_sha256=run.spine_sha256
            )
            artifacts.append(
                self._artifact(gltf_path, "gltf-viewport", "model/gltf+json")
            )
            requirements_path = self.project_dir / "requirements.yaml"
            self._write_requirements_view(spine, requirements_path)
            artifacts_root = self.project_dir / "artifacts"
            artifacts_root.mkdir(parents=True, exist_ok=True)
            latest = artifacts_root / "latest"
            staging = Path(
                tempfile.mkdtemp(prefix=".latest.", suffix=".tmp", dir=artifacts_root)
            )
            backup: Path | None = None
            try:
                for artifact in artifacts:
                    source = self.project_dir / artifact.path
                    destination = staging / source.relative_to(artifact_dir)
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(source, destination)
                if latest.exists() or latest.is_symlink():
                    backup = artifacts_root / f".latest.bak.{uuid4().hex[:8]}"
                    latest.rename(backup)
                try:
                    staging.rename(latest)
                except Exception:
                    if backup is not None and backup.exists() and not latest.exists():
                        backup.rename(latest)
                    raise
                if backup is not None:
                    shutil.rmtree(backup, ignore_errors=True)
            except Exception:
                if staging.exists():
                    shutil.rmtree(staging, ignore_errors=True)
                raise
            run.metadata.update(getattr(self.cad_build, "run_metadata", {}))
            run.outputs = artifacts
            run.status = RunStatus.SUCCEEDED
            run.verification_status = VerificationStatus.UNVERIFIED
            run.finished_at = self._now()
            run.metadata = {
                **run.metadata,
                "root_node": spine.root.id,
                "artifact_dir": artifact_dir.relative_to(self.project_dir).as_posix(),
            }
            self._write_run(run)
            build_view = {
                "run_id": run.run_id,
                "root": spine.root.id,
                "artifacts": [
                    artifact.model_dump(mode="json") for artifact in artifacts
                ],
            }
            (self._run_dir(run.run_id) / "build.json").write_text(
                json.dumps(build_view, indent=2) + "\n", encoding="utf-8"
            )
            return BuildOutcome(
                spine=spine, run=run, built=built, artifact_dir=artifact_dir
            )
        except Exception as exc:
            self._fail(run, exc)
            raise

    def build(self) -> dict[str, Any]:
        outcome = self._build()
        return {
            "run_id": outcome.run.run_id,
            "status": outcome.run.status.value,
            "verification_status": outcome.run.verification_status.value,
            "artifacts": [
                artifact.model_dump(mode="json") for artifact in outcome.run.outputs
            ],
            "artifact_dir": outcome.artifact_dir.relative_to(
                self.project_dir
            ).as_posix(),
        }

    def list_adapters(self) -> list[str]:
        return self.registry.names()

    def probe_adapters(self, backend: str = "auto") -> list[dict[str, Any]]:
        return self.registry.probe_all(backend=backend)

    def run(
        self,
        adapter_name: str = "geometry_check",
        *,
        workshop_path: str | Path | None = None,
        parameters: dict[str, Any] | None = None,
        force_build: bool = False,
        backend: str = "auto",
    ) -> dict[str, Any]:
        adapter = self.registry.get(adapter_name)
        requires_build = force_build or getattr(adapter, "requires_build", True)
        workshop: WorkshopProfile | None = None
        resolved_workshop_path: Path | None = None
        workshop_sha256: str | None = None
        if workshop_path is not None:
            workshop, resolved_workshop_path, workshop_sha256 = self._require_workshop(
                workshop_path
            )

        ctx_params = dict(parameters or {})
        if backend and "backend" not in ctx_params:
            ctx_params["backend"] = backend
        # Optional adapter preflight runs before CAD/build work.  Errors
        # after run creation still follow the normal failed-run path below.
        preflight = getattr(adapter, "preflight", None)
        if callable(preflight):
            preflight_spine, preflight_report = validate_project(self.project_dir)
            if preflight_spine is None or not preflight_report.valid:
                raise ValueError(
                    "Spine validation failed: "
                    + json.dumps(preflight_report.model_dump(mode="json"))
                )
            preflight(
                parameters=ctx_params,
                spine=preflight_spine,
                project_dir=self.project_dir,
            )

        if requires_build:
            outcome = self._build()
            spine = outcome.spine
        else:
            outcome = None
            validated_spine, report = validate_project(self.project_dir)
            if validated_spine is None or not report.valid:
                raise ValueError(
                    "Spine validation failed: "
                    + json.dumps(report.model_dump(mode="json"))
                )
            spine = validated_spine
        run = self._new_run(
            spine,
            RunType.SOLVER,
            adapter.name,
            adapter.version,
            workshop_sha256=workshop_sha256,
            parameters=ctx_params,
        )
        try:
            if outcome:
                ctx_params["build_run_id"] = outcome.run.run_id
            if resolved_workshop_path is not None:
                ctx_params["workshop_path"] = str(resolved_workshop_path)
            context = AdapterContext(
                project_dir=self.project_dir,
                run_dir=self._run_dir(run.run_id),
                spine=spine,
                build=outcome.built if outcome else None,
                parameters=ctx_params,
                workshop=workshop,
                workshop_path=resolved_workshop_path,
                workshop_sha256=workshop_sha256,
            )
            result = adapter.run(context)
            run.command = result.command
            run.metrics = result.metrics
            run.requirement_results = result.requirement_results
            run.outputs = result.artifacts
            run.inputs = [*(outcome.run.outputs if outcome else []), *result.inputs]
            run.metadata = {**run.metadata, **dict(result.metadata)}
            if outcome:
                run.metadata["build_run_id"] = outcome.run.run_id
            run.status = RunStatus.SUCCEEDED
            run.verification_status = VerificationStatus(
                result.metadata.get("verification_status", "unverified")
            )
            run.finished_at = self._now()
            self._write_run(run)
            self._write_requirements_view(
                spine,
                self.project_dir / "requirements.yaml",
                result.requirement_results,
            )
            return {
                "run_id": run.run_id,
                "build_run_id": outcome.run.run_id if outcome else None,
                "adapter": run.adapter,
                "status": run.status.value,
                "verification_status": run.verification_status.value,
                **(
                    {"backend": run.metadata["backend"]}
                    if "backend" in run.metadata
                    else {}
                ),
                **(
                    {"workshop_sha256": run.workshop_sha256}
                    if run.workshop_sha256
                    else {}
                ),
                "metrics": {
                    key: value.model_dump(mode="json")
                    for key, value in run.metrics.items()
                },
                "requirement_results": [
                    value.model_dump(mode="json") for value in run.requirement_results
                ],
                "artifacts": [value.model_dump(mode="json") for value in run.outputs],
                "metadata": run.metadata,
            }
        except Exception as exc:
            self._fail(run, exc)
            raise

    def _run_cad_build(
        self,
        param_overrides: dict[str, Any] | None = None,
        save_to_spine: bool = False,
        export_glb: bool = True,
        export_step: bool = True,
    ) -> dict[str, Any]:
        """Build the project's CAD script via solidcraft.headless() with optional parameter overrides,
        exporting artifacts/latest/<name>.glb and artifacts/<name>.step and optionally updating spine.yaml."""
        import pint
        import solidcraft

        spine_path = self.project_dir / "spine.yaml"
        if not spine_path.is_file():
            raise FileNotFoundError(f"spine.yaml not found in {self.project_dir}")
        spine_data = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
        if not isinstance(spine_data, dict):
            raise ValueError(f"Invalid spine.yaml structure in {spine_path}")

        def _find_script_node(node: Any) -> dict[str, Any] | None:
            if not isinstance(node, dict):
                return None
            src = node.get("source")
            if isinstance(src, dict) and src.get("script"):
                return node
            for child in node.get("children") or []:
                found = _find_script_node(child)
                if found is not None:
                    return found
            return None

        target_node = _find_script_node(spine_data.get("root"))
        if target_node is None:
            raise ValueError(f"No node with source.script found in {spine_path}")

        source_cfg = target_node["source"]
        script_rel = str(source_cfg["script"])
        entrypoint_name = str(source_cfg.get("entrypoint") or "build")
        script_path = (self.project_dir / script_rel).resolve()
        if not script_path.is_file():
            raise FileNotFoundError(f"CAD script not found: {script_path}")

        project_meta = spine_data.get("project") or {}
        project_name = str(project_meta.get("name") or self.project_dir.name).strip() or "model"
        default_unit = str(
            source_cfg.get("length_unit")
            or project_meta.get("default_length_unit")
            or "mm"
        )

        ureg = pint.UnitRegistry()

        def _to_quantity(raw: Any, fallback_unit: str) -> Any:
            if isinstance(raw, bool):
                raise ValueError(f"Boolean is not a valid CAD parameter value: {raw!r}")
            if hasattr(raw, "magnitude") and hasattr(raw, "units"):
                return raw
            if isinstance(raw, dict) and "value" in raw:
                unit = str(raw.get("unit") or fallback_unit)
                return ureg.Quantity(float(raw["value"]), unit)
            if isinstance(raw, (int, float)):
                return ureg.Quantity(float(raw), fallback_unit)
            if isinstance(raw, str):
                parsed = ureg.Quantity(raw.strip())
                if not hasattr(parsed, "units"):
                    return ureg.Quantity(float(parsed), fallback_unit)
                if parsed.dimensionless:
                    return ureg.Quantity(float(parsed.magnitude), fallback_unit)
                return parsed
            raise ValueError(f"Unsupported CAD parameter value: {raw!r}")

        raw_params = target_node.get("parameters")
        if not isinstance(raw_params, dict):
            raw_params = {}
            target_node["parameters"] = raw_params

        existing_units: dict[str, str] = {}
        pint_params: dict[str, Any] = {}
        for key, raw_val in raw_params.items():
            q = _to_quantity(raw_val, default_unit)
            unit_str = (
                str(raw_val.get("unit"))
                if isinstance(raw_val, dict) and raw_val.get("unit")
                else (format(q.units, "~") or default_unit)
            )
            existing_units[str(key)] = unit_str
            pint_params[str(key)] = q

        if param_overrides:
            for key, raw_override in param_overrides.items():
                k = str(key)
                fb_unit = existing_units.get(k, default_unit)
                q = _to_quantity(raw_override, fb_unit)
                pint_params[k] = q
                if isinstance(raw_override, str) or (
                    isinstance(raw_override, dict) and raw_override.get("unit")
                ):
                    existing_units[k] = format(q.units, "~") or fb_unit
                elif k not in existing_units:
                    existing_units[k] = format(q.units, "~") or fb_unit

        spec = importlib.util.spec_from_file_location(
            f"eng_cad_build_{project_name}", str(script_path)
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Could not load CAD script module from {script_path}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        entrypoint = getattr(module, entrypoint_name, None)
        if not callable(entrypoint):
            raise AttributeError(
                f"Entrypoint {entrypoint_name!r} not found or not callable in {script_path}"
            )

        glb_path: Path | None = None
        step_path: Path | None = None
        if export_glb:
            glb_path = self.project_dir / "artifacts" / "latest" / f"{project_name}.glb"
            glb_path.parent.mkdir(parents=True, exist_ok=True)
        if export_step:
            step_path = self.project_dir / "artifacts" / f"{project_name}.step"
            step_path.parent.mkdir(parents=True, exist_ok=True)

        with solidcraft.headless(allow_paths=[str(self.project_dir)]) as design:
            entrypoint(pint_params, design)
            if glb_path is not None:
                design.tool(
                    "export",
                    path=str(glb_path.resolve()),
                    format="glb",
                    quality="finest",
                    hierarchy=True,
                )
            if step_path is not None:
                design.call(
                    "file.export",
                    path=str(step_path.resolve()),
                )

        serialized_params: dict[str, dict[str, Any]] = {}
        for key, q in pint_params.items():
            unit_label = existing_units.get(key) or format(q.units, "~") or "dimensionless"
            serialized_params[key] = {
                "value": float(q.magnitude),
                "unit": unit_label,
            }

        saved = False
        if save_to_spine:
            for key, entry in serialized_params.items():
                raw_params[key] = dict(entry)
            spine_path.write_text(
                yaml.safe_dump(spine_data, sort_keys=False), encoding="utf-8"
            )
            saved = True

        return {
            "glb_path": str(glb_path) if glb_path is not None else None,
            "step_path": str(step_path) if step_path is not None else None,
            "parameters": serialized_params,
            "saved_to_spine": saved,
        }

    def fea_preflight(
        self,
        *,
        static_case: dict[str, Any],
        step_file: str | None = None,
        mesh_size_mm: float = 15.0,
        element_order: int = 1,
        parts: list[str] | None = None,
        force_build: bool = False,
        force_mesh: bool = False,
        backend: str = "auto",
    ) -> dict[str, Any]:
        """Build/mesh (cached) and validate FEA selectors, connectivity, and DOFs before solving."""
        return core_preflight_fea(
            self,
            static_case=static_case,
            step_file=step_file,
            mesh_size_mm=mesh_size_mm,
            element_order=element_order,
            parts=parts,
            force_build=force_build,
            force_mesh=force_mesh,
            backend=backend,
        )

    def fea_run(
        self,
        *,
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
        """One-shot declarative FEA: CAD build -> Gmsh mesh -> preflight -> CalculiX solve."""
        return core_run_fea(
            self,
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

    def fea_sweep(
        self,
        *,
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
        """Run multiple FEA load cases over a single cached CAD build and Gmsh mesh."""
        return core_run_fea_sweep(
            self,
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

    def evaluate_workshop(
        self, workshop_path: str | Path, *, build: bool = False
    ) -> dict[str, Any]:
        """Run dynamic workshop DFM, part splitting, BOM selection, make-vs-buy, and verification plan."""
        run_result = self.run(
            "workshop_dfm", workshop_path=workshop_path, force_build=build
        )
        report_artifact = next(
            (a for a in run_result["artifacts"] if a["role"] == "workshop-dfm-report"),
            None,
        )
        evaluation = (
            json.loads(
                (self.project_dir / report_artifact["path"]).read_text(encoding="utf-8")
            )
            if report_artifact is not None
            else {}
        )
        return {
            **run_result,
            "workshop_id": evaluation.get("workshop_id"),
            "workshop_name": evaluation.get("workshop_name"),
            "evaluation": evaluation,
        }

    def generate_traveler(
        self, workshop_path: str | Path, *, node_ids: list[str] | None = None
    ) -> dict[str, Any]:
        """Generate a Tier B human-in-the-loop measurement traveler from spine + workshop."""
        spine, report = validate_project(self.project_dir)
        if spine is None or not report.valid:
            raise ValueError(
                "Spine validation failed: " + json.dumps(report.model_dump(mode="json"))
            )
        workshop, _, workshop_sha256 = self._require_workshop(workshop_path)
        traveler = build_measurement_traveler(
            spine,
            workshop,
            spine_sha256=report.spine_sha256,
            workshop_sha256=workshop_sha256,
            node_ids=node_ids,
            project_dir=self.project_dir,
        )
        traveler_dir = self._run_dir(traveler.traveler_id)
        traveler_dir.mkdir(parents=True, exist_ok=True)
        traveler_path = traveler_dir / "traveler.json"
        traveler_path.write_text(
            json.dumps(traveler.model_dump(mode="json", exclude_none=True), indent=2)
            + "\n",
            encoding="utf-8",
        )
        artifact = self._artifact(
            traveler_path, "measurement-traveler", "application/json"
        )
        store = self._ensure_store()
        if store is not None:
            try:
                _, head_rev = store.head()
                store.save_traveler(traveler, revision_id=head_rev.revision_id)
            except Exception:
                pass
        return {
            "traveler": traveler.model_dump(mode="json", exclude_none=True),
            "artifact": artifact.model_dump(mode="json"),
        }

    def ingest_traveler_readings(
        self,
        traveler_id: str,
        readings: list[dict[str, Any]],
        *,
        workshop_path: str | Path | None = None,
        update_spine: bool = True,
    ) -> dict[str, Any]:
        """Ingest Tier B operator measurements into immutable provenance and node verification."""
        traveler_path = self._run_dir(traveler_id) / "traveler.json"
        if not traveler_path.is_file():
            raise ValueError(
                f"Unknown measurement traveler {traveler_id!r}; call eng_generate_traveler to create one."
            )
        traveler = MeasurementTraveler.model_validate(
            json.loads(traveler_path.read_text(encoding="utf-8"))
        )

        spine, report = validate_project(self.project_dir)
        if spine is None or not report.valid:
            raise ValueError(
                "Spine validation failed: " + json.dumps(report.model_dump(mode="json"))
            )
        workshop: WorkshopProfile | None = None
        workshop_sha256 = traveler.workshop_sha256
        if workshop_path is not None:
            workshop, _, workshop_sha256 = self._require_workshop(workshop_path)

        original_spine_hash = report.spine_sha256
        run = self._new_run(
            spine,
            RunType.MEASUREMENT,
            "human_traveler",
            "0.1.0",
            workshop_sha256=workshop_sha256,
        )
        try:
            parsed_readings = [
                TravelerReading.model_validate(item) for item in readings
            ]
            run_dir = self._run_dir(run.run_id)
            evidence_path = run_dir / "traveler-readings.json"
            evidence_rel = (
                evidence_path.resolve().relative_to(self.project_dir).as_posix()
            )

            metrics, results, node_verification, warnings = evaluate_traveler_readings(
                traveler,
                parsed_readings,
                workshop,
                evidence_rel,
            )
            stale_traveler = traveler.spine_sha256 != original_spine_hash
            if stale_traveler:
                warnings.append(
                    "Spine changed after this measurement traveler was generated"
                )

            evidence_payload = {
                "run_id": run.run_id,
                "traveler_id": traveler.traveler_id,
                "workshop_id": traveler.workshop_id,
                "workshop_sha256": workshop_sha256,
                "traveler_spine_sha256": traveler.spine_sha256,
                "measured_spine_sha256": original_spine_hash,
                "stale_traveler": stale_traveler,
                "readings": [
                    r.model_dump(mode="json", exclude_none=True)
                    for r in parsed_readings
                ],
                "requirement_results": [
                    r.model_dump(mode="json", exclude_none=True) for r in results
                ],
                "node_verification": node_verification,
                "warnings": warnings,
            }
            evidence_path.write_text(
                json.dumps(evidence_payload, indent=2) + "\n", encoding="utf-8"
            )
            evidence_artifact = self._artifact(
                evidence_path, "measurement-readings", "application/json"
            )
            traveler_artifact = self._artifact(
                traveler_path, "measurement-traveler", "application/json"
            )

            if update_spine and node_verification:
                results_by_req = {r.requirement_id: r for r in results}
                for node, _ in walk_nodes(spine.root):
                    nv = node_verification.get(node.id)
                    if nv is None:
                        continue
                    for req in node.requirements:
                        res = results_by_req.get(req.id)
                        if res is None:
                            continue
                        merged_req_evidence = sorted(
                            set(req.verification.evidence) | set(res.evidence)
                        )
                        req.verification = Verification(
                            status=res.status,
                            evidence=merged_req_evidence,
                            last_run_id=run.run_id,
                        )
                    merged_node_evidence = sorted(
                        set(node.verification.evidence) | set(nv["evidence"])
                    )
                    node.verification = Verification(
                        status=VerificationStatus(nv["status"]),
                        evidence=merged_node_evidence,
                        last_run_id=run.run_id,
                    )
                candidate = validate_spine(spine, self.project_dir, self._spine_hash())
                if not candidate.valid:
                    raise ValueError(
                        "Node verification provenance update failed validation: "
                        + json.dumps(candidate.model_dump(mode="json"))
                    )
                write_spine(self.project_dir, spine)
                run.spine_sha256 = self._spine_hash()
                store = self._ensure_store()
                if isinstance(store, SqliteProjectStore):
                    store.record_exported_spine_sha256(run.spine_sha256)

            run.command = ["traveler", "ingest", traveler.traveler_id]
            run.inputs = [traveler_artifact]
            run.outputs = [evidence_artifact]
            run.metrics = metrics
            run.requirement_results = results
            run.verification_status = VerificationStatus(
                summarize_status([r.model_dump(mode="json") for r in results])
                if results
                else "unverified"
            )
            run.metadata = {
                **run.metadata,
                "traveler_id": traveler.traveler_id,
                "traveler_spine_sha256": traveler.spine_sha256,
                "workshop_id": traveler.workshop_id,
                "stale_traveler": stale_traveler,
                "warnings": warnings,
                "node_verification": node_verification,
            }
            run.status = RunStatus.SUCCEEDED
            run.finished_at = self._now()
            self._write_run(run)
            self._write_requirements_view(
                spine, self.project_dir / "requirements.yaml", results
            )
            return {
                "run_id": run.run_id,
                "traveler_id": traveler.traveler_id,
                "status": run.status.value,
                "verification_status": run.verification_status.value,
                "metrics": {
                    key: value.model_dump(mode="json")
                    for key, value in run.metrics.items()
                },
                "requirement_results": [
                    value.model_dump(mode="json") for value in run.requirement_results
                ],
                "node_verification": node_verification,
                "warnings": warnings,
                "artifacts": [value.model_dump(mode="json") for value in run.outputs],
            }
        except Exception as exc:
            self._fail(run, exc)
            raise

    def list_hardware_drivers(self) -> list[dict[str, Any]]:
        return self.hardware_registry.describe()

    def execute_hardware(
        self,
        workshop_path: str | Path,
        equipment_id: str,
        operation: str,
        *,
        parameters: dict[str, Any] | None = None,
        approval: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Execute a Tier A hardware/instrument driver operation with safety limits & approval audit."""
        spine, report = validate_project(self.project_dir)
        if spine is None or not report.valid:
            raise ValueError(
                "Spine validation failed: " + json.dumps(report.model_dump(mode="json"))
            )
        workshop, _, workshop_sha256 = self._require_workshop(workshop_path)

        equipment: InstrumentCapability | FabricationCapability | None = next(
            (item for item in workshop.instruments if item.id == equipment_id), None
        )
        if equipment is None:
            equipment = next(
                (item for item in workshop.fabrication if item.id == equipment_id), None
            )
        if equipment is None:
            valid_ids = sorted(
                {item.id for item in workshop.instruments}
                | {item.id for item in workshop.fabrication}
            )
            available = ", ".join(valid_ids) or "none"
            raise HardwareError(
                f"Unknown equipment id {equipment_id!r} in workshop {workshop.id!r} "
                f"(valid equipment IDs: {available})"
            )
        if equipment.control is None:
            raise HardwareError(
                f"Equipment {equipment_id!r} has no automated control interface "
                "(manual Tier B/C only; use eng_generate_traveler for guided Tier B measurements)"
            )

        driver = self.hardware_registry.get(equipment.control.driver)
        run = self._new_run(
            spine,
            RunType.HARDWARE,
            f"hardware:{driver.name}",
            driver.version,
            workshop_sha256=workshop_sha256,
        )
        try:
            parsed_approval = (
                HumanApproval.model_validate(approval) if approval is not None else None
            )
            ctx = HardwareExecutionContext(
                project_dir=self.project_dir,
                run_dir=self._run_dir(run.run_id),
                workshop=workshop,
                workshop_sha256=workshop_sha256,
                equipment=equipment,
                operation=operation,
                parameters=dict(parameters or {}),
                approval=parsed_approval,
            )
            result = driver.execute(ctx)
            run.command = result.command
            run.metrics = result.metrics
            run.requirement_results = result.requirement_results
            run.inputs = result.inputs
            run.outputs = result.artifacts
            run.metadata = {
                **run.metadata,
                **dict(result.metadata),
                "workshop_id": workshop.id,
                "equipment_id": equipment.id,
                "operation": operation,
                "actuates_hardware": result.actuates_hardware,
                **(
                    {"approved_by": parsed_approval.approver} if parsed_approval else {}
                ),
            }
            run.status = RunStatus.SUCCEEDED
            run.verification_status = (
                VerificationStatus(
                    summarize_status(
                        [r.model_dump(mode="json") for r in result.requirement_results]
                    )
                )
                if result.requirement_results
                else VerificationStatus.UNVERIFIED
            )
            run.finished_at = self._now()
            self._write_run(run)
            return {
                "run_id": run.run_id,
                "equipment_id": equipment.id,
                "driver": driver.name,
                "tier": driver.tier.value,
                "operation": operation,
                "actuates_hardware": result.actuates_hardware,
                "status": run.status.value,
                "metrics": {
                    key: value.model_dump(mode="json")
                    for key, value in run.metrics.items()
                },
                "artifacts": [value.model_dump(mode="json") for value in run.outputs],
                "raw_response": result.raw_response,
            }
        except Exception as exc:
            self._fail(run, exc)
            raise

    def get_run(self, run_id: str) -> dict[str, Any]:
        return self._read_run(run_id).model_dump(mode="json", exclude_none=True)

    def update_node(
        self,
        node_id: str,
        patch: dict[str, Any],
        *,
        expected_revision_id: str | None = None,
        author: str = "agent",
        message: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(patch, dict):
            raise ValueError("Node patch must be a JSON object (dict)")
        spine, report = self._load_and_validate()
        if spine is None or not report.valid:
            issue_summary = "; ".join(
                f"{issue.path}: {issue.message}" for issue in report.issues
            )
            raise ValueError(
                f"Cannot edit an invalid spine ({issue_summary or 'validation failed'}); "
                "run eng_validate and fix spine.yaml first."
            )
        node = find_node(spine.root, node_id)
        if node is None:
            available_nodes = ", ".join(
                sorted(candidate.id for candidate, _ in walk_nodes(spine.root))
            )
            raise ValueError(
                f"Unknown node {node_id!r} (available nodes: {available_nodes})"
            )

        def merge(old: Any, new: Any) -> Any:
            if isinstance(old, dict) and isinstance(new, dict):
                result = dict(old)
                for key, value in new.items():
                    if value is None:
                        result.pop(key, None)
                    else:
                        result[key] = merge(result.get(key), value)
                return result
            return new

        updated = Node.model_validate(merge(node.model_dump(mode="json"), patch))
        if node_id == spine.root.id:
            spine.root = updated
        else:
            for parent, _ in walk_nodes(spine.root):
                for index, child in enumerate(parent.children):
                    if child.id == node_id:
                        parent.children[index] = updated
                        break
        # Validate the candidate in memory before committing.
        candidate_report = validate_spine(spine, self.project_dir, self._spine_hash())
        if not candidate_report.valid:
            raise ValueError(
                "Spine edit failed validation: "
                + json.dumps(candidate_report.model_dump(mode="json"))
            )
        store = self._ensure_store()
        if store is not None:
            store.commit_spine(
                spine,
                author=author,
                message=message or f"Update node {node_id}",
                expected_revision_id=expected_revision_id,
            )
            if self._auto_export_yaml:
                store.export_yaml(
                    "HEAD",
                    include_verification=False,
                    write_requirements=True,
                )
        else:
            write_spine(self.project_dir, spine)
        return self.inspect()

    # ------------------------------------------------------------------
    # Versioning operations (backed by ProjectStore)
    # ------------------------------------------------------------------

    def history(self, ref: str = "HEAD", *, limit: int = 50) -> dict[str, Any]:
        store = self._require_store()
        head_ref, _ = store.head()
        revisions = store.list_revisions(ref, limit=limit)
        return {
            "head_ref": head_ref,
            "ref": ref,
            "revisions": [r.model_dump(mode="json") for r in revisions],
        }

    def diff(self, from_ref: str, to_ref: str = "HEAD") -> dict[str, Any]:
        store = self._require_store()
        from_rev = store.resolve_ref(from_ref)
        to_rev = store.resolve_ref(to_ref)
        changes = store.diff_revisions(from_rev.revision_id, to_rev.revision_id)
        return {
            "from_revision_id": from_rev.revision_id,
            "to_revision_id": to_rev.revision_id,
            "changes": [c.model_dump(mode="json") for c in changes],
        }

    def list_refs(self) -> dict[str, Any]:
        store = self._require_store()
        head_ref, head_rev = store.head()
        refs = store.list_refs()
        return {
            "head_ref": head_ref,
            "revision_id": head_rev.revision_id,
            "refs": [r.model_dump(mode="json") for r in refs],
        }

    def create_branch(self, name: str, from_ref: str = "HEAD") -> dict[str, Any]:
        store = self._require_store()
        ref = store.create_branch(name, from_ref=from_ref)
        return ref.model_dump(mode="json")

    def checkout(self, ref: str) -> dict[str, Any]:
        store = self._require_store()
        rev = store.checkout(ref)
        if self._auto_export_yaml:
            store.export_yaml(
                "HEAD", include_verification=False, write_requirements=True
            )
        head_ref, _ = store.head()
        return {
            "head_ref": head_ref,
            "revision": rev.model_dump(mode="json"),
        }

    def create_tag(self, name: str, ref: str = "HEAD") -> dict[str, Any]:
        store = self._require_store()
        tag = store.create_tag(name, ref=ref)
        return tag.model_dump(mode="json")

    def rollback(
        self,
        to_ref: str,
        *,
        author: str = "user",
        message: str | None = None,
    ) -> dict[str, Any]:
        store = self._require_store()
        rev = store.rollback(to_ref, author=author, message=message)
        if self._auto_export_yaml:
            store.export_yaml(
                "HEAD", include_verification=False, write_requirements=True
            )
        head_ref, _ = store.head()
        return {
            "head_ref": head_ref,
            "revision": rev.model_dump(mode="json"),
        }

    def export_yaml(
        self,
        ref: str = "HEAD",
        *,
        include_verification: bool = False,
        write_requirements: bool = True,
    ) -> dict[str, Any]:
        store = self._require_store()
        rev = store.resolve_ref(ref)
        exported_path = store.export_yaml(
            rev.revision_id,
            include_verification=include_verification,
            write_requirements=write_requirements,
        )
        return {
            "path": exported_path.relative_to(self.project_dir).as_posix(),
            "revision_id": rev.revision_id,
            "design_hash": rev.design_hash,
        }

    def import_yaml(
        self,
        path: str | Path | None = None,
        *,
        author: str = "import",
        message: str = "Import from spine.yaml",
        branch: str | None = None,
    ) -> dict[str, Any]:
        store = self._require_store()
        source = Path(path) if path is not None else None
        if source is not None and not source.is_absolute():
            source = (self.project_dir / source).resolve()
        rev = store.import_yaml(
            source,
            author=author,
            message=message,
            branch=branch,
        )
        return {
            "imported": rev is not None,
            "revision": rev.model_dump(mode="json") if rev is not None else None,
        }
