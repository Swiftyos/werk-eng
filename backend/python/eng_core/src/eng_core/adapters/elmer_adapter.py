"""Elmer FEM adapter for project-owned multiphysics cases.

The SIF is authoritative for materials, equations, boundary conditions, and
output requests. The adapter stages the SIF and its declared Elmer mesh, then
requires real solver completion and supported physical output metrics.
"""

from __future__ import annotations

import json
import re
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..models import Quantity
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    build_unavailable_result,
    evaluate_adapter_requirements,
    make_artifact,
    provenance_metadata,
    resolve_backend,
    safe_project_path,
)

ELMER_SPEC = ExecutionSpec(
    adapter="elmer",
    domain="multiphysics",
    native_binaries=("ElmerSolver",),
    docker_image=None,
    # Elmer prints its banner for --version but exits nonzero without STARTINFO.
    version_args=("--version",),
    install_hint="Install ElmerSolver from an official platform package or build https://github.com/ElmerCSC/elmerfem. No verified Docker image is configured.",
    timeout_seconds=300.0,
)

_NUMBER = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"


def parse_elmer_outputs(stdout_text: str, scalars_text: str = "") -> dict[str, float]:
    """Parse ElmerSolver stdout and optional named SaveScalars output."""
    parsed: dict[str, float] = {}
    iterations = len(
        re.findall(r"Steady state iteration:\s*\d+", stdout_text, flags=re.IGNORECASE)
    )
    if iterations:
        parsed["solver_iterations"] = float(iterations)
    rel_matches = re.findall(
        rf"Relative Change\s*:\s*({_NUMBER})", stdout_text, flags=re.IGNORECASE
    )
    if rel_matches:
        parsed["relative_change"] = float(rel_matches[-1])

    key_patterns = {
        "min_temperature_k": rf"min[_ ]temperature\s*[:=]\s*({_NUMBER})",
        "max_temperature_k": rf"max[_ ]temperature\s*[:=]\s*({_NUMBER})",
        "max_displacement_m": rf"max[_ ]displacement\s*[:=]\s*({_NUMBER})",
        "max_von_mises_pa": rf"max[_ ](?:von_mises|stress)\s*[:=]\s*({_NUMBER})",
        "electric_energy_j": rf"electric[_ ]energy\s*[:=]\s*({_NUMBER})",
        "acoustic_spl_db": rf"acoustic[_ ]spl\s*[:=]\s*({_NUMBER})",
    }
    combined = stdout_text + "\n" + scalars_text
    for key, pattern in key_patterns.items():
        matches = re.findall(pattern, combined, flags=re.IGNORECASE)
        if matches:
            parsed[key] = float(matches[-1])
    return parsed


def parse_elmer_mesh_db(sif_text: str) -> Path:
    """Return the relative mesh directory declared by an Elmer SIF."""
    match = re.search(
        r'^\s*Mesh\s+DB\s+"([^"]*)"\s+"([^"]+)"',
        sif_text,
        flags=re.IGNORECASE | re.MULTILINE,
    )
    if not match:
        raise AdapterError("Elmer SIF must declare a relative 'Mesh DB' directory")
    base, name = match.groups()
    combined = Path(base) / name if base not in ("", ".", "./") else Path(name)
    if combined.is_absolute() or ".." in combined.parts:
        raise AdapterError(
            f"Elmer Mesh DB must be case-relative without '..': {combined}"
        )
    return combined


def parse_elmer_profile(
    profile_text: str,
    names_text: str,
    variable: str,
    *,
    expected_samples: int | None = None,
) -> dict[str, Any]:
    """Extract one named variable from Elmer SaveLine output and its metadata."""
    columns: dict[int, str] = {}
    for line in names_text.splitlines():
        match = re.match(r"^\s*(\d+):\s*(.+?)\s*$", line)
        if match:
            columns[int(match.group(1))] = match.group(2)
    wanted = variable.strip().lower()
    matching = [
        index for index, name in columns.items() if name.strip().lower() == wanted
    ]
    if len(matching) != 1:
        available = ", ".join(columns[index] for index in sorted(columns)) or "none"
        raise AdapterError(
            f"Elmer profile variable {variable!r} was not unique; available columns: {available}"
        )
    column = matching[0]

    values: list[float] = []
    for line_number, raw_line in enumerate(profile_text.splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split()
        try:
            row = [float(part) for part in parts]
        except ValueError as exc:
            raise AdapterError(
                f"Elmer profile line {line_number} is not numeric"
            ) from exc
        if column > len(row):
            raise AdapterError(
                f"Elmer profile line {line_number} has no column {column}"
            )
        values.append(row[column - 1])
    if not values:
        raise AdapterError("Elmer profile contained no samples")
    if expected_samples is not None and len(values) != expected_samples:
        raise AdapterError(
            f"Elmer profile contained {len(values)} samples; expected {expected_samples}"
        )
    return {"column": column, "values": values}


def _case_path(project_dir: Path, case_file: Path, raw_path: str, label: str) -> Path:
    rel = Path(raw_path)
    if rel.is_absolute() or ".." in rel.parts:
        raise AdapterError(f"{label} must be case-relative without '..': {raw_path!r}")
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


class MultiphysicsAdapter:
    name = "multiphysics"
    implementation_name = "elmer"
    version = "0.2.0"
    domain = "multiphysics"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(ELMER_SPEC, backend=backend)  # type: ignore[arg-type]
        if availability.version:
            match = re.search(
                r"ELMER SOLVER \(v ([^)]+)\)", availability.version, flags=re.IGNORECASE
            )
            if match:
                availability = replace(availability, version=match.group(1))
        return replace(availability, adapter=self.name)

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        timeout_seconds = float(
            config.get("timeout_seconds", ELMER_SPEC.timeout_seconds)
        )
        raw_sif = str(config.get("sif_file", "")).strip()
        if not raw_sif:
            raise AdapterError(
                "Elmer requires a project-owned 'sif_file' containing materials, boundary conditions, "
                "and output requests; incomplete generated cases are not executed"
            )
        sif_path = safe_project_path(context.project_dir, raw_sif)
        if not sif_path.is_file():
            raise AdapterError(f"Elmer SIF not found: {raw_sif}")
        sif_text = sif_path.read_text(encoding="utf-8")
        mesh_db = parse_elmer_mesh_db(sif_text)
        mesh_dir = _case_path(
            context.project_dir, sif_path, mesh_db.as_posix(), "Elmer mesh directory"
        )
        if not mesh_dir.is_dir():
            raise AdapterError(f"Elmer mesh directory not found: {mesh_db}")

        profile_variable = str(config.get("profile_variable", "")).strip()
        normalized_profile_variable = re.sub(
            r"[^a-z0-9]+", "_", profile_variable.lower()
        ).strip("_")
        if profile_variable and normalized_profile_variable not in (
            "temperature",
            "displacement",
        ):
            raise AdapterError(
                "Elmer profile_variable must be 'temperature' or 'displacement'"
            )
        raw_profile_file = str(config.get("profile_file", "")).strip()
        raw_expected = config.get("expected_samples")
        expected_samples = int(raw_expected) if raw_expected is not None else None
        if expected_samples is not None and expected_samples <= 0:
            raise AdapterError("Elmer expected_samples must be positive")
        if raw_profile_file and not profile_variable:
            raise AdapterError("Elmer profile_file also requires profile_variable")
        if not raw_profile_file and (profile_variable or expected_samples is not None):
            raise AdapterError(
                "Elmer profile_variable and expected_samples require profile_file"
            )

        project_dir = context.project_dir.resolve()
        sif_rel = sif_path.relative_to(project_dir)
        staged: dict[str, str | bytes] = {sif_rel.as_posix(): sif_text}
        inputs = [
            make_artifact(sif_path, context.project_dir, "elmer-sif", "text/plain")
        ]

        mesh_files = sorted(path for path in mesh_dir.rglob("*") if path.is_file())
        if not mesh_files:
            raise AdapterError(f"Elmer mesh directory is empty: {mesh_db}")
        for path in mesh_dir.rglob("*"):
            if path.is_symlink():
                raise AdapterError(f"Elmer mesh symlinks are not staged: {path}")
        required_mesh_files = {
            "mesh.header",
            "mesh.nodes",
            "mesh.elements",
            "mesh.boundary",
        }
        missing_mesh_files = sorted(
            name for name in required_mesh_files if not (mesh_dir / name).is_file()
        )
        if missing_mesh_files:
            raise AdapterError(
                f"Elmer mesh is missing required files: {', '.join(missing_mesh_files)}"
            )
        for path in mesh_files:
            rel = path.relative_to(project_dir)
            staged[rel.as_posix()] = path.read_bytes()
            inputs.append(
                make_artifact(
                    path, context.project_dir, "elmer-mesh", "application/octet-stream"
                )
            )

        raw_extra_inputs = config.get("input_files", [])
        if not isinstance(raw_extra_inputs, list):
            raise AdapterError(
                "Elmer input_files must be a list of case-relative paths"
            )
        for raw_input in raw_extra_inputs:
            path = _case_path(
                context.project_dir, sif_path, str(raw_input), "Elmer input file"
            )
            if not path.is_file():
                raise AdapterError(f"Elmer input file not found: {raw_input}")
            rel = path.relative_to(project_dir)
            staged[rel.as_posix()] = path.read_bytes()
            inputs.append(
                make_artifact(
                    path, context.project_dir, "elmer-input", "application/octet-stream"
                )
            )

        startinfo_rel = sif_rel.parent / "ELMERSOLVER_STARTINFO"
        staged[startinfo_rel.as_posix()] = sif_path.name + "\n"
        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, staged)
        work_dir = stage_dir / sif_rel.parent

        outcome = self.runtime.execute(
            ELMER_SPEC,
            [sif_path.name],
            run_dir=context.run_dir,
            work_dir=work_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            docker_command=["ElmerSolver", sif_path.name],
            input_hash=input_hash,
        )
        if not outcome.available:
            return build_unavailable_result(
                self.implementation_name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
                {"sif_file": raw_sif, "mesh_db": mesh_db.as_posix()},
            )
        if not outcome.succeeded:
            raise AdapterError(
                outcome.stderr.strip()
                or outcome.stdout.strip()
                or "ElmerSolver execution failed"
            )
        if "ALL DONE" not in outcome.stdout.upper():
            raise AdapterError(
                "ElmerSolver returned success without the 'ALL DONE' completion marker"
            )

        scalars_path = _output_path(
            work_dir,
            str(config.get("scalars_file", "scalars.dat")),
            "Elmer scalars file",
        )
        scalars_text = (
            scalars_path.read_text(encoding="utf-8", errors="replace")
            if scalars_path.is_file()
            else ""
        )
        parsed: dict[str, Any] = parse_elmer_outputs(outcome.stdout, scalars_text)
        artifacts = []
        if scalars_path.is_file():
            artifacts.append(
                make_artifact(
                    scalars_path, context.project_dir, "elmer-scalars", "text/plain"
                )
            )

        profile_path: Path | None = None
        if raw_profile_file:
            profile_path = _output_path(
                work_dir, raw_profile_file, "Elmer profile file"
            )
            if not profile_path.is_file():
                raise AdapterError(
                    f"Elmer completed without writing profile file: {raw_profile_file}"
                )
            names_path = Path(str(profile_path) + ".names")
            names_text = (
                names_path.read_text(encoding="utf-8", errors="replace")
                if names_path.is_file()
                else ""
            )
            profile = parse_elmer_profile(
                profile_path.read_text(encoding="utf-8", errors="replace"),
                names_text,
                profile_variable,
                expected_samples=expected_samples,
            )
            values = profile["values"]
            parsed["profile_sample_count"] = float(len(values))
            parsed["profile_column"] = float(profile["column"])
            if normalized_profile_variable == "temperature":
                parsed["min_temperature_k"] = min(values)
                parsed["max_temperature_k"] = max(values)
            else:
                parsed["max_displacement_m"] = max(abs(value) for value in values)
            artifacts.append(
                make_artifact(
                    profile_path, context.project_dir, "elmer-profile", "text/plain"
                )
            )
            if names_path.is_file():
                artifacts.append(
                    make_artifact(
                        names_path,
                        context.project_dir,
                        "elmer-profile-metadata",
                        "text/plain",
                    )
                )
        elif expected_samples is not None:
            raise AdapterError("Elmer expected_samples requires profile_file")

        physical_keys = {
            "min_temperature_k",
            "max_temperature_k",
            "max_displacement_m",
            "max_von_mises_pa",
            "electric_energy_j",
            "acoustic_spl_db",
        }
        if not physical_keys.intersection(parsed):
            raise AdapterError(
                "Elmer completed without supported physical metrics; configure named SaveScalars "
                "output or a temperature/displacement SaveLine profile"
            )

        metrics: dict[str, Quantity] = {}
        if "min_temperature_k" in parsed:
            metrics["min_temperature"] = Quantity(
                value=round(parsed["min_temperature_k"], 6), unit="K"
            )
        if "max_temperature_k" in parsed:
            metrics["max_temperature"] = Quantity(
                value=round(parsed["max_temperature_k"], 6), unit="K"
            )
        if "max_displacement_m" in parsed:
            metrics["max_displacement"] = Quantity(
                value=round(parsed["max_displacement_m"] * 1000.0, 6), unit="mm"
            )
        if "max_von_mises_pa" in parsed:
            metrics["max_von_mises_stress"] = Quantity(
                value=round(parsed["max_von_mises_pa"] * 1e-6, 6), unit="MPa"
            )
        if "electric_energy_j" in parsed:
            metrics["electric_energy"] = Quantity(
                value=round(parsed["electric_energy_j"], 6), unit="J"
            )
        if "acoustic_spl_db" in parsed:
            metrics["acoustic_spl"] = Quantity(
                value=round(parsed["acoustic_spl_db"], 6), unit="dB"
            )
        if "solver_iterations" in parsed:
            metrics["solver_iterations"] = Quantity(
                value=parsed["solver_iterations"], unit="count"
            )
        if "relative_change" in parsed:
            metrics["relative_change"] = Quantity(
                value=parsed["relative_change"], unit="dimensionless"
            )

        report_path = context.run_dir / "elmer-report.json"
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    "sif_file": raw_sif,
                    "mesh_db": mesh_db.as_posix(),
                    "parsed": parsed,
                    "profile_values": profile["values"]
                    if profile_path is not None
                    else None,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        artifacts.append(report_artifact)

        evidence = [artifact.path for artifact in artifacts]
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, evidence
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
                    "sif_file": raw_sif,
                    "mesh_db": mesh_db.as_posix(),
                    "completion_marker": True,
                },
            ),
            command=outcome.command,
        )
