"""SU2 adapter for project-owned aerodynamic CFD cases.

The CFG is authoritative for markers, boundary conditions, numerical methods,
and convergence settings. The adapter stages the declared mesh and additional
inputs, validates coefficient history output, and fails on empty or explicitly
non-converged results unless non-converged studies are explicitly allowed.
"""

from __future__ import annotations

import csv
import io
import json
import re
from pathlib import Path
from typing import Any

from ..models import Quantity
from .artifact_refs import resolve_artifact_reference
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    build_unavailable_result,
    evaluate_adapter_requirements,
    format_execution_error,
    make_artifact,
    provenance_metadata,
    resolve_backend,
    safe_project_path,
    validate_backend,
)

SU2_SPEC = ExecutionSpec(
    adapter="su2",
    domain="cfd",
    native_binaries=("SU2_CFD",),
    docker_image=None,
    # SU2 reports its version in help; --version is unsupported.
    version_args=("--help",),
    install_hint="Install SU2 from https://su2code.github.io or build the official source. No verified Docker image is configured.",
    timeout_seconds=600.0,
)

_SUPPORTED_SOLVERS = {"EULER", "RANS", "INC_RANS", "NAVIER_STOKES"}
_COEFFICIENT_OUTPUTS = {"LIFT", "DRAG", "MOMENT_X", "MOMENT_Y", "MOMENT_Z"}
_BOUNDARY_MARKERS = {
    "MARKER_EULER",
    "MARKER_FAR",
    "MARKER_SYMMETRY",
    "MARKER_NEARFIELD_BOUNDARY",
    "MARKER_HEATFLUX",
    "MARKER_ISOTHERMAL",
    "MARKER_INLET",
    "MARKER_OUTLET",
    "MARKER_SUPERSONIC_INLET",
    "MARKER_SUPERSONIC_EXIT",
    "MARKER_RIEMANN",
    "MARKER_EXHAUST",
    "MARKER_FAN",
    "MARKER_CUSTOM",
    "MARKER_PYTHON_CUSTOM",
}


def parse_su2_config(config_text: str) -> dict[str, str]:
    """Parse top-level SU2 KEY=VALUE settings, ignoring percent comments."""
    settings: dict[str, str] = {}
    for raw_line in config_text.splitlines():
        line = raw_line.split("%", 1)[0].strip()
        if not line or "=" not in line:
            continue
        key, value = line.split("=", 1)
        settings[key.strip().upper()] = value.strip()
    return settings


def _output_tokens(value: str) -> set[str]:
    return set(re.findall(r"[A-Z][A-Z0-9_]*", value.upper()))


def _marker_names(value: str) -> list[str]:
    return [
        item.strip() for item in value.strip().strip("()").split(",") if item.strip()
    ]


_MARKER_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")


def _boundary_marker_names(value: str) -> list[str]:
    """Extract marker names while ignoring numeric boundary-condition options."""

    return [item for item in _marker_names(value) if _MARKER_NAME_RE.fullmatch(item)]


def parse_su2_mesh_markers(mesh_text: str) -> dict[str, int]:
    """Parse SU2 ASCII MARKER_TAG/MARKER_ELEMS pairs, rejecting malformed sections."""

    markers: dict[str, int] = {}
    pending_tag: str | None = None
    declared_count: int | None = None
    for line_number, raw_line in enumerate(mesh_text.splitlines(), start=1):
        line = raw_line.split("%", 1)[0].strip()
        if not line or "=" not in line:
            continue
        raw_key, raw_value = line.split("=", 1)
        key = raw_key.strip().upper()
        value = raw_value.strip()
        if key == "NMARK":
            if declared_count is not None:
                raise AdapterError("SU2 mesh declares NMARK more than once")
            try:
                declared_count = int(value)
            except ValueError as exc:
                raise AdapterError(
                    f"Malformed SU2 NMARK on line {line_number}: {value!r}"
                ) from exc
            if declared_count < 0:
                raise AdapterError("SU2 NMARK must not be negative")
        elif key == "MARKER_TAG":
            if pending_tag is not None:
                raise AdapterError(
                    f"SU2 marker {pending_tag!r} has no MARKER_ELEMS before line {line_number}"
                )
            if not value:
                raise AdapterError(f"Empty SU2 MARKER_TAG on line {line_number}")
            if value in markers:
                raise AdapterError(f"Duplicate SU2 MARKER_TAG: {value!r}")
            pending_tag = value
        elif key == "MARKER_ELEMS":
            if pending_tag is None:
                raise AdapterError(
                    f"SU2 MARKER_ELEMS without MARKER_TAG on line {line_number}"
                )
            try:
                element_count = int(value)
            except ValueError as exc:
                raise AdapterError(
                    f"Malformed SU2 MARKER_ELEMS for {pending_tag!r}: {value!r}"
                ) from exc
            if element_count < 0:
                raise AdapterError(
                    f"SU2 MARKER_ELEMS for {pending_tag!r} must not be negative"
                )
            markers[pending_tag] = element_count
            pending_tag = None
    if pending_tag is not None:
        raise AdapterError(f"SU2 marker {pending_tag!r} has no MARKER_ELEMS")
    if declared_count is not None and declared_count != len(markers):
        raise AdapterError(
            f"SU2 NMARK declares {declared_count} markers but {len(markers)} were parsed"
        )
    return markers


def _required_mesh_markers(settings: dict[str, str]) -> set[str]:
    required: set[str] = set()
    for key in sorted(_BOUNDARY_MARKERS):
        if key not in settings:
            continue
        names = _boundary_marker_names(settings[key])
        if not names:
            raise AdapterError(f"SU2 {key} must declare at least one marker name")
        required.update(names)
    monitoring = _marker_names(settings.get("MARKER_MONITORING", ""))
    if not monitoring:
        raise AdapterError(
            "SU2 config must declare a non-empty MARKER_MONITORING surface"
        )
    if any(not _MARKER_NAME_RE.fullmatch(name) for name in monitoring):
        raise AdapterError("SU2 MARKER_MONITORING contains an invalid marker name")
    required.update(monitoring)
    return required


def _validate_mesh_markers(mesh_text: str, settings: dict[str, str]) -> dict[str, int]:
    markers = parse_su2_mesh_markers(mesh_text)
    required = _required_mesh_markers(settings)
    missing = sorted(name for name in required if name not in markers)
    empty = sorted(name for name in required if name in markers and markers[name] == 0)
    if missing or empty:
        details = []
        if missing:
            details.append(f"missing markers: {', '.join(missing)}")
        if empty:
            details.append(f"zero MARKER_ELEMS: {', '.join(empty)}")
        raise AdapterError(
            "SU2 mesh marker validation failed (" + "; ".join(details) + ")"
        )
    return {name: markers[name] for name in sorted(required)}


def parse_su2_history_csv(
    csv_text: str,
    *,
    residual_log10_threshold: float = -4.0,
) -> dict[str, float]:
    """Parse SU2 history.csv; residual columns are log10 values in SU2 v8+."""
    reader = csv.DictReader(io.StringIO(csv_text))
    rows = list(reader)
    if not rows:
        return {}
    last = {
        key.strip().strip('"').strip(): value.strip()
        for key, value in rows[-1].items()
        if key is not None and value is not None
    }

    def pick(*keys: str) -> float | None:
        for key in keys:
            for column, value in last.items():
                if column.lower() == key.lower():
                    try:
                        return float(value)
                    except ValueError:
                        pass
        return None

    out: dict[str, float] = {"sample_count": float(len(rows))}
    iteration = pick("Inner_Iter", "Iteration", "ITER", "Time_Iter")
    out["iterations"] = (
        iteration if iteration is not None else float(max(len(rows) - 1, 0))
    )
    cl = pick("CL", "Lift")
    cd = pick("CD", "Drag")
    cmz = pick("CMz", "CM_z", "Moment_z", "MOMENT_Z")
    residual = pick("rms[Rho]", "rms[P]", "rms[U]", "rms[Density]")
    if cl is not None:
        out["lift_coefficient"] = cl
    if cd is not None:
        out["drag_coefficient"] = cd
    if cl is not None and cd is not None and abs(cd) > 1e-12:
        out["lift_to_drag"] = cl / cd
    if cmz is not None:
        out["moment_coefficient"] = cmz
    if residual is not None:
        out["final_residual_log10"] = residual
        out["residual_log10_threshold"] = residual_log10_threshold
        out["converged"] = 1.0 if residual <= residual_log10_threshold else 0.0
    return out


def _case_relative_path(raw_path: str, label: str) -> Path:
    if not raw_path or "\x00" in raw_path:
        raise AdapterError(f"{label} must be a non-empty case-relative path")
    rel = Path(raw_path)
    if rel.is_absolute() or ".." in rel.parts or rel == Path("."):
        raise AdapterError(f"{label} must be case-relative without '..': {raw_path!r}")
    return rel


def _case_path(project_dir: Path, case_file: Path, raw_path: str, label: str) -> Path:
    rel = _case_relative_path(raw_path, label)
    resolved = (case_file.parent / rel).resolve()
    try:
        resolved.relative_to(project_dir.resolve())
    except ValueError as exc:
        raise AdapterError(
            f"{label} escapes the project directory: {raw_path!r}"
        ) from exc
    return resolved


def _output_path(work_dir: Path, raw_path: str, label: str) -> Path:
    rel = Path(raw_path)
    if rel.is_absolute() or ".." in rel.parts:
        raise AdapterError(f"{label} must be case-relative without '..': {raw_path!r}")
    return work_dir / rel


def _as_bool(value: Any) -> bool:
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "false", "no", "off")
    return bool(value)


class _SU2Runner:
    implementation_name = "su2"
    version = "0.2.0"
    domain = "cfd"
    requires_build = False

    def __init__(
        self, runtime: ExecutionRuntime | None = None, *, name: str = "aerodynamics"
    ) -> None:
        self.name = name
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        return self.runtime.probe(SU2_SPEC, backend=validate_backend(backend))

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        timeout_seconds = float(config.get("timeout_seconds", SU2_SPEC.timeout_seconds))
        raw_config_file = str(config.get("config_file", "")).strip()
        if not raw_config_file:
            raise AdapterError(
                "SU2 requires a project-owned 'config_file' with mesh, marker boundary conditions, "
                "numerical settings, convergence criteria, and coefficient HISTORY_OUTPUT"
            )
        config_path = safe_project_path(context.project_dir, raw_config_file)
        if not config_path.is_file():
            raise AdapterError(f"SU2 config file not found: {raw_config_file}")
        config_text = config_path.read_text(encoding="utf-8")
        settings = parse_su2_config(config_text)

        solver = settings.get("SOLVER", "").upper()
        if solver not in _SUPPORTED_SOLVERS:
            raise AdapterError(
                f"Unsupported or missing SU2 SOLVER {solver!r}; expected one of {sorted(_SUPPORTED_SOLVERS)}"
            )
        adjoint = settings.get("MATH_PROBLEM", "DIRECT").upper() == "DISCRETE_ADJOINT"
        mesh_filename = settings.get("MESH_FILENAME", "").strip()
        if not mesh_filename:
            raise AdapterError("SU2 config must declare MESH_FILENAME")
        if settings.get("TABULAR_FORMAT", "CSV").upper() != "CSV":
            raise AdapterError("SU2 adapter requires TABULAR_FORMAT= CSV")
        history_tokens = _output_tokens(settings.get("HISTORY_OUTPUT", ""))
        if not history_tokens.intersection(_COEFFICIENT_OUTPUTS):
            raise AdapterError(
                "SU2 HISTORY_OUTPUT must explicitly include LIFT, DRAG, or MOMENT_*; "
                "SCREEN_OUTPUT alone does not persist coefficients"
            )
        if not any(token.startswith("RMS") for token in history_tokens):
            raise AdapterError("SU2 HISTORY_OUTPUT must include an RMS residual column")
        if not _marker_names(settings.get("MARKER_MONITORING", "")):
            raise AdapterError(
                "SU2 config must declare a non-empty MARKER_MONITORING surface"
            )
        if not any(
            _boundary_marker_names(settings.get(marker, ""))
            for marker in _BOUNDARY_MARKERS
        ):
            raise AdapterError(
                "SU2 config must declare at least one physical boundary marker"
            )

        residual_threshold = float(settings.get("CONV_RESIDUAL_MINVAL", "-4"))
        require_converged = _as_bool(config.get("require_converged", True))
        project_dir = context.project_dir.resolve()
        config_rel = config_path.relative_to(project_dir)
        staged: dict[str, str | bytes] = {config_rel.as_posix(): config_text}
        inputs = [
            make_artifact(config_path, context.project_dir, "su2-cfg", "text/plain")
        ]

        mesh_metadata: dict[str, Any] = {}
        has_mesh_artifact = "mesh_artifact" in config
        raw_mesh_artifact = config.get("mesh_artifact")
        if has_mesh_artifact:
            resolved_mesh = resolve_artifact_reference(
                project_dir,
                raw_mesh_artifact,
                role="mesh-su2",
                adapter="meshing",
            )
            mesh_rel = _case_relative_path(mesh_filename, "SU2 mesh filename")
            staged_mesh_rel = config_rel.parent / mesh_rel
            mesh_bytes = resolved_mesh.path.read_bytes()
            staged[staged_mesh_rel.as_posix()] = mesh_bytes
            inputs.append(resolved_mesh.artifact)
            mesh_metadata = {
                "mesh_artifact": resolved_mesh.descriptor(project_dir),
                "mesh_source_run_id": resolved_mesh.run_id,
                "mesh_source_adapter": resolved_mesh.run_adapter,
                "mesh_staged_path": staged_mesh_rel.as_posix(),
            }
        else:
            mesh_path = _case_path(
                context.project_dir, config_path, mesh_filename, "SU2 mesh filename"
            )
            if not mesh_path.is_file():
                raise AdapterError(f"SU2 mesh file not found: {mesh_filename}")
            mesh_rel = mesh_path.relative_to(project_dir)
            mesh_bytes = mesh_path.read_bytes()
            staged[mesh_rel.as_posix()] = mesh_bytes
            inputs.append(
                make_artifact(mesh_path, context.project_dir, "su2-mesh", "text/plain")
            )
        try:
            mesh_text = mesh_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise AdapterError("SU2 mesh must be UTF-8 ASCII text") from exc
        has_su2_records = any(
            token in mesh_text
            for token in ("NPOIN=", "NELEM=", "NMARK=", "MARKER_TAG=", "MARKER_ELEMS=")
        )
        if has_mesh_artifact or has_su2_records:
            validated_markers = _validate_mesh_markers(mesh_text, settings)
            mesh_metadata["mesh_marker_validation"] = "markers-and-elements"
        else:
            # Pre-handoff project fixtures could be opaque to the adapter. Keep
            # that project-owned path compatible, but never extend it to artifacts
            # or meshes that actually contain SU2 records.
            validated_markers = {}
            mesh_metadata["mesh_marker_validation"] = "legacy-project-mesh"

        raw_extra_inputs = config.get("input_files", [])
        if not isinstance(raw_extra_inputs, list):
            raise AdapterError("SU2 input_files must be a list of case-relative paths")
        for raw_input in raw_extra_inputs:
            path = _case_path(
                context.project_dir, config_path, str(raw_input), "SU2 input file"
            )
            if not path.is_file():
                raise AdapterError(f"SU2 input file not found: {raw_input}")
            rel = path.relative_to(project_dir)
            if rel.as_posix() in staged:
                raise AdapterError(f"Duplicate staged SU2 input path: {rel.as_posix()}")
            staged[rel.as_posix()] = path.read_bytes()
            inputs.append(
                make_artifact(
                    path, context.project_dir, "su2-input", "application/octet-stream"
                )
            )

        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, staged)
        work_dir = stage_dir / config_rel.parent
        outcome = self.runtime.execute(
            SU2_SPEC,
            [config_path.name],
            run_dir=context.run_dir,
            work_dir=work_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            docker_command=["SU2_CFD", config_path.name],
            input_hash=input_hash,
        )
        if not outcome.available:
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
                {
                    "config_file": raw_config_file,
                    "solver": solver,
                    **mesh_metadata,
                    "mesh_markers": validated_markers,
                },
            )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))

        conv_filename = settings.get("CONV_FILENAME", "history").strip()
        history_name = (
            conv_filename
            if conv_filename.lower().endswith(".csv")
            else conv_filename + ".csv"
        )
        history_path = _output_path(work_dir, history_name, "SU2 history filename")
        if not history_path.is_file():
            raise AdapterError(f"SU2_CFD completed without writing {history_name}")
        parsed = parse_su2_history_csv(
            history_path.read_text(encoding="utf-8", errors="replace"),
            residual_log10_threshold=residual_threshold,
        )
        if not parsed:
            raise AdapterError("SU2 history.csv contained no data rows")
        log_converged = "all convergence criteria satisfied" in outcome.stdout.lower()
        parsed["log_converged"] = 1.0 if log_converged else 0.0
        if log_converged:
            parsed["converged"] = 1.0
        if require_converged and not parsed.get("converged"):
            residual = parsed.get("final_residual_log10")
            detail = (
                f"final log10 residual {residual}"
                if residual is not None
                else "no parsed residual"
            )
            raise AdapterError(
                f"SU2_CFD did not converge ({detail}); inspect the run log and convergence settings"
            )

        physical_keys = {"lift_coefficient", "drag_coefficient", "moment_coefficient"}
        if not physical_keys.intersection(parsed):
            raise AdapterError(
                "SU2 history contained no supported lift, drag, or moment coefficients"
            )

        metrics: dict[str, Quantity] = {}
        for key in (
            "lift_coefficient",
            "drag_coefficient",
            "moment_coefficient",
            "lift_to_drag",
            "final_residual_log10",
        ):
            if key in parsed:
                metrics[key] = Quantity(
                    value=round(parsed[key], 9), unit="dimensionless"
                )
        metrics["iterations"] = Quantity(value=parsed["iterations"], unit="count")
        metrics["converged"] = Quantity(
            value=parsed.get("converged", 0.0), unit="count"
        )

        report_path = context.run_dir / "su2-report.json"
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    "config_file": raw_config_file,
                    "solver": solver,
                    "adjoint": adjoint,
                    "residual_semantics": "log10",
                    "residual_log10_threshold": residual_threshold,
                    "require_converged": require_converged,
                    **mesh_metadata,
                    "mesh_markers": validated_markers,
                    "parsed": parsed,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        history_artifact = make_artifact(
            history_path, context.project_dir, "su2-history", "text/csv"
        )
        artifacts = [report_artifact, history_artifact]
        results, status = evaluate_adapter_requirements(
            context.spine,
            self.name,
            metrics,
            [report_artifact.path, history_artifact.path],
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=artifacts,
            inputs=inputs,
            metadata=provenance_metadata(
                outcome,
                status,
                {
                    "config_file": raw_config_file,
                    "solver": solver,
                    "adjoint": adjoint,
                    "converged": bool(parsed.get("converged")),
                    "log_converged": log_converged,
                    "residual_semantics": "log10",
                    **mesh_metadata,
                    "mesh_markers": validated_markers,
                },
            ),
            command=outcome.command,
        )
