"""openEMS 3D FDTD electromagnetics adapter for project-owned simulations."""

from __future__ import annotations

import json
from dataclasses import replace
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
    format_execution_error,
    make_artifact,
    provenance_metadata,
    read_json_report,
    resolve_backend,
    safe_project_path,
    validate_backend,
)

OPENEMS_IMPORT_CHECK = (
    "from CSXCAD import ContinuousStructure; from openEMS import openEMS; "
    "import importlib.metadata as m; "
    "print('openEMS==' + m.version('openEMS')); "
    "print('CSXCAD==' + m.version('CSXCAD'))"
)

OPENEMS_SPEC = ExecutionSpec(
    adapter="openems",
    domain="electromagnetics",
    native_binaries=("openems-python",),
    version_args=("-c", OPENEMS_IMPORT_CHECK),
    version_required=True,
    docker_image=None,
    install_hint=(
        "Provide an openems-python wrapper for a dedicated interpreter with openEMS and CSXCAD "
        "installed. Build both from the official openEMS-Project sources; no verified Docker image is configured."
    ),
    timeout_seconds=600.0,
)


class ElectromagneticsAdapter:
    name = "electromagnetics"
    implementation_name = "openems"
    version = "0.1.0"
    domain = "electromagnetics"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(
            OPENEMS_SPEC, backend=validate_backend(backend)
        )
        return replace(availability, adapter=self.name)

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        timeout_seconds = float(
            config.get("timeout_seconds", OPENEMS_SPEC.timeout_seconds)
        )
        script_name = str(config.get("script", "")).strip()
        if not script_name:
            raise AdapterError(
                "openEMS requires a project-owned 'script' that runs the simulation and writes "
                "openems-summary.json from real solver output; no placeholder metrics are generated"
            )

        script_path = safe_project_path(context.project_dir, script_name)
        if not script_path.is_file():
            raise AdapterError(f"openEMS script not found: {script_name}")
        script_text = script_path.read_text(encoding="utf-8")
        extra_inputs: list[Any] = [
            make_artifact(
                script_path, context.project_dir, "openems-source", "text/x-python"
            )
        ]

        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, {"sim.py": script_text})
        inputs = [
            *extra_inputs,
            make_artifact(
                stage_dir / "sim.py",
                context.project_dir,
                "openems-script",
                "text/x-python",
            ),
        ]
        exec_spec = replace(OPENEMS_SPEC, timeout_seconds=timeout_seconds)

        avail = self.probe_availability(backend=backend)
        if not avail.available:
            outcome = self.runtime.execute(
                exec_spec,
                ["sim.py"],
                run_dir=context.run_dir,
                work_dir=stage_dir,
                backend=backend,
                input_hash=input_hash,
            )
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
            )

        if avail.backend == "unavailable":
            raise AdapterError(
                "openEMS availability did not provide an execution backend"
            )
        outcome = self.runtime.execute(
            exec_spec,
            ["sim.py"],
            run_dir=context.run_dir,
            work_dir=stage_dir,
            backend=avail.backend,
            timeout_seconds=timeout_seconds,
            input_hash=input_hash,
        )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))

        summary_path = stage_dir / "openems-summary.json"
        summary = read_json_report(summary_path, self.name, outcome)

        metrics: dict[str, Quantity] = {}
        if "s11_min_db" in summary:
            metrics["s11_min"] = Quantity(value=float(summary["s11_min_db"]), unit="dB")
        if "resonant_frequency_ghz" in summary:
            metrics["resonant_frequency"] = Quantity(
                value=float(summary["resonant_frequency_ghz"]), unit="GHz"
            )
        if "vswr_min" in summary:
            metrics["vswr_min"] = Quantity(
                value=float(summary["vswr_min"]), unit="dimensionless"
            )
        if "bandwidth_10db_mhz" in summary:
            metrics["bandwidth_10db"] = Quantity(
                value=float(summary["bandwidth_10db_mhz"]), unit="MHz"
            )
        if "radiation_efficiency" in summary:
            metrics["radiation_efficiency"] = Quantity(
                value=float(summary["radiation_efficiency"]), unit="dimensionless"
            )
        if "peak_gain_dbi" in summary:
            metrics["peak_gain"] = Quantity(
                value=float(summary["peak_gain_dbi"]), unit="dBi"
            )
        if not metrics:
            raise AdapterError("openEMS summary contained no supported metrics")

        summary_artifact = make_artifact(
            summary_path, context.project_dir, "solver-summary", "application/json"
        )
        report_path = context.run_dir / "openems-report.json"
        report_path.write_text(
            json.dumps({"adapter": self.name, "summary": summary}, indent=2) + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        evidence = [report_artifact.path, summary_artifact.path]
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, evidence
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=[report_artifact, summary_artifact],
            inputs=inputs,
            metadata=provenance_metadata(outcome, status, {"script": script_name}),
            command=outcome.command,
        )
