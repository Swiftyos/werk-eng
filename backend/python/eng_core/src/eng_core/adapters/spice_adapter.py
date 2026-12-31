"""SPICE (ngspice / Xyce) circuit simulation adapter (DC, AC, transient, Monte Carlo)."""

from __future__ import annotations

import json
import math
import re
from dataclasses import replace
from typing import Any

from ..models import Quantity
from ..units import as_quantity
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
)

SPICE_SPEC = ExecutionSpec(
    adapter="spice",
    domain="electronics",
    native_binaries=("ngspice", "Xyce"),
    docker_image=None,
    version_args=("--version",),
    install_hint="Install ngspice ('brew install ngspice' or OS package) or Xyce from official sources. No verified Docker image is configured.",
    timeout_seconds=180.0,
)

_MEAS_UNIT_HINTS = {
    "bw": "Hz",
    "freq": "Hz",
    "f3db": "Hz",
    "fc": "Hz",
    "gain": "dB",
    "phase": "deg",
    "margin": "deg",
    "vout": "V",
    "vin": "V",
    "v_": "V",
    "iout": "A",
    "iin": "A",
    "i_": "A",
    "power": "W",
    "rise": "s",
    "fall": "s",
    "delay": "s",
    "overshoot": "dimensionless",
}


def _infer_spice_unit(name: str) -> str:
    lower = name.lower()
    for prefix, unit in _MEAS_UNIT_HINTS.items():
        if prefix in lower:
            return unit
    return "dimensionless"


def parse_spice_operating_point(stdout_text: str) -> dict[str, float]:
    """Parse DC operating-point node voltages and branch currents from SPICE stdout."""
    op: dict[str, float] = {}
    for line in stdout_text.splitlines():
        m = re.match(
            r"^\s*([vi]\([a-zA-Z0-9_.:-]+\)|[a-zA-Z][a-zA-Z0-9_.:#-]*)\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)",
            line,
        )
        if m:
            key = m.group(1).strip().lower()
            if key.startswith(("v(", "i(")):
                try:
                    val = float(m.group(2))
                    if math.isfinite(val):
                        op[key] = val
                except ValueError:
                    pass
    return op


def parse_spice_measurements(stdout_text: str) -> dict[str, float]:
    """Parse ngspice / Xyce .meas output lines (e.g. 'f3db = 1.5915e+03')."""
    results: dict[str, float] = {}
    pattern = re.compile(
        r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([-+]?\d*\.\d+(?:[eE][-+]?\d+)?|[-+]?\d+(?:[eE][-+]?\d+)?)"
    )
    for line in stdout_text.splitlines():
        m = pattern.match(line)
        if m:
            key = m.group(1).lower()
            if key in ("index", "time", "frequency", "temp", "tnom", "circuit"):
                continue
            try:
                val = float(m.group(2))
                if math.isfinite(val):
                    results[key] = val
            except ValueError:
                pass
    return results


def build_spice_netlist(
    *,
    base_netlist: str,
    circuit_params: dict[str, Any],
) -> str:
    """Inject Pint-validated .param overrides into a SPICE netlist."""
    param_lines: list[str] = []
    for key, val in sorted(circuit_params.items()):
        if isinstance(val, dict) and "value" in val and "unit" in val:
            q = as_quantity(val)
            base_q = q.to_base_units()
            param_lines.append(f".param {key}={float(base_q.magnitude):.8g}")
        elif isinstance(val, (int, float)) and not isinstance(val, bool):
            param_lines.append(f".param {key}={float(val):.8g}")
    if not param_lines:
        return base_netlist
    lines = base_netlist.splitlines()
    if not lines:
        return "\n".join(param_lines) + "\n"
    return "\n".join([lines[0], *param_lines, *lines[1:]]) + "\n"


class CircuitSimAdapter:
    name = "circuit_sim"
    implementation_name = "spice"
    version = "0.1.0"
    domain = "electronics"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(SPICE_SPEC, backend=backend)  # type: ignore[arg-type]
        return replace(availability, adapter=self.name)

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        engine = str(config.get("engine", "ngspice")).lower()
        if engine not in ("ngspice", "xyce"):
            raise AdapterError(
                f"Unsupported SPICE engine {engine!r}; expected 'ngspice' or 'xyce'"
            )
        analysis = str(config.get("analysis", "ac")).lower()
        if analysis not in ("dc", "ac", "tran", "monte_carlo"):
            raise AdapterError(
                f"Unsupported SPICE analysis {analysis!r}; expected dc, ac, tran, or monte_carlo"
            )
        timeout_seconds = float(
            config.get("timeout_seconds", SPICE_SPEC.timeout_seconds)
        )

        raw_netlist = config.get("netlist")
        inline_netlist = config.get("netlist_content")
        raw_schematic = config.get("schematic")
        extra_inputs: list[Any] = []
        if raw_netlist:
            netlist_path = safe_project_path(context.project_dir, str(raw_netlist))
            if not netlist_path.is_file():
                raise AdapterError(f"SPICE netlist not found: {raw_netlist}")
            base_text = netlist_path.read_text(encoding="utf-8")
            extra_inputs.append(
                make_artifact(
                    netlist_path, context.project_dir, "spice-source", "text/plain"
                )
            )
        elif isinstance(inline_netlist, str) and inline_netlist.strip():
            base_text = inline_netlist
        elif raw_schematic:
            from .kicad_adapter import KICAD_SPEC, stage_kicad_project_companions

            sch_path = safe_project_path(context.project_dir, str(raw_schematic))
            if not sch_path.is_file():
                raise AdapterError(f"KiCad schematic not found: {raw_schematic}")
            extra_inputs.append(
                make_artifact(
                    sch_path, context.project_dir, "kicad-schematic", "text/plain"
                )
            )
            sch_stage_dir = context.run_dir / "sch_stage"
            sch_staged: dict[str, str | bytes] = {sch_path.name: sch_path.read_bytes()}
            stage_kicad_project_companions(
                sch_path, context.project_dir, sch_staged, extra_inputs
            )
            _, sch_hash = self.runtime.stage_files(sch_stage_dir, sch_staged)
            export_out = self.runtime.execute(
                KICAD_SPEC,
                [
                    "sch",
                    "export",
                    "netlist",
                    "--format",
                    "spice",
                    "--output",
                    "exported.cir",
                    sch_path.name,
                ],
                run_dir=context.run_dir,
                work_dir=sch_stage_dir,
                backend=backend,
                timeout_seconds=timeout_seconds,
                input_hash=sch_hash,
            )
            if not export_out.available or not export_out.succeeded:
                raise AdapterError(
                    "Failed to export SPICE netlist from KiCad schematic: "
                    + format_execution_error(self.name, export_out)
                )
            exported_cir = sch_stage_dir / "exported.cir"
            if not exported_cir.is_file():
                raise AdapterError("kicad-cli completed without writing exported.cir")
            base_text = exported_cir.read_text(encoding="utf-8", errors="replace")
        else:
            raise AdapterError(
                "SPICE adapter requires 'netlist' (file path), 'netlist_content', or 'schematic' (.kicad_sch)"
            )

        extra_commands = list(config.get("extra_commands") or [])
        preset = str(config.get("preset") or "").strip().lower()
        if preset:
            probe = str(config.get("probe_node") or "out").strip()
            if preset == "ac_filter":
                f_start = str(config.get("start_freq") or "1k")
                f_stop = str(config.get("stop_freq") or "100Meg")
                f_target = str(config.get("target_freq") or "10Meg")
                extra_commands.extend(
                    [
                        f".ac dec 50 {f_start} {f_stop}",
                        f".meas ac vout_target find v({probe}) at={f_target}",
                    ]
                )
            elif preset == "dc_bias":
                extra_commands.append(".op")
            elif preset == "tran_step":
                t_step = str(config.get("step_time") or "1u")
                t_stop = str(config.get("stop_time") or "1m")
                extra_commands.extend(
                    [
                        f".tran {t_step} {t_stop}",
                        f".meas tran vout_max max v({probe})",
                        f".meas tran vout_min min v({probe})",
                    ]
                )
            else:
                raise AdapterError(
                    f"Unsupported SPICE preset {preset!r}; expected 'ac_filter', 'dc_bias', or 'tran_step'"
                )
        if extra_commands:
            lines = base_text.splitlines()
            end_idx = next(
                (i for i, ln in enumerate(lines) if ln.strip().lower() == ".end"),
                len(lines),
            )
            inserted = [str(cmd) for cmd in extra_commands]
            lines = [*lines[:end_idx], *inserted, *lines[end_idx:]]
            if end_idx == len(base_text.splitlines()):
                lines.append(".end")
            base_text = "\n".join(lines) + "\n"

        circuit_params = config.get("circuit_parameters", {})
        if not isinstance(circuit_params, dict):
            raise AdapterError("SPICE 'circuit_parameters' must be a mapping")
        netlist_text = build_spice_netlist(
            base_netlist=base_text, circuit_params=circuit_params
        )

        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(
            stage_dir, {"circuit.cir": netlist_text}
        )
        inputs = [
            *extra_inputs,
            make_artifact(
                stage_dir / "circuit.cir",
                context.project_dir,
                "spice-netlist",
                "text/plain",
            ),
        ]

        spec = ExecutionSpec(
            adapter=SPICE_SPEC.adapter,
            domain=SPICE_SPEC.domain,
            native_binaries=("ngspice",) if engine == "ngspice" else ("Xyce",),
            docker_image=SPICE_SPEC.docker_image,
            version_args=SPICE_SPEC.version_args,
            install_hint=SPICE_SPEC.install_hint,
            timeout_seconds=timeout_seconds,
        )
        cli_args = ["-b", "circuit.cir"] if engine == "ngspice" else ["circuit.cir"]
        outcome = self.runtime.execute(
            spec,
            cli_args,
            run_dir=context.run_dir,
            work_dir=stage_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            docker_command=[spec.native_binaries[0], *cli_args],
            input_hash=input_hash,
        )
        if not outcome.available:
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
                {"engine": engine, "analysis": analysis},
            )
        if not outcome.succeeded:
            err_msg = format_execution_error(self.name, outcome)
            if "can't parse" in outcome.stderr.lower() or "doanalyses" in outcome.stderr.lower():
                err_msg += (
                    " Hint: in ngspice batch mode use 'find v(node)' (not vdb/vm) "
                    "and avoid mixing .op with .ac in the same netlist, or use preset='ac_filter'|'dc_bias'|'tran_step'."
                )
            raise AdapterError(err_msg)

        parsed = parse_spice_measurements(outcome.stdout)
        operating_point = parse_spice_operating_point(outcome.stdout)
        unit_overrides = (
            config.get("metric_units", {})
            if isinstance(config.get("metric_units"), dict)
            else {}
        )
        metrics: dict[str, Quantity] = {}
        for key, val in parsed.items():
            unit = str(unit_overrides.get(key) or _infer_spice_unit(key))
            metrics[key] = Quantity(value=val, unit=unit)

        report_path = context.run_dir / "spice-report.json"
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    "engine": engine,
                    "analysis": analysis,
                    "measurements": parsed,
                    "operating_point": operating_point,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_artifact.path]
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=[report_artifact],
            inputs=inputs,
            metadata=provenance_metadata(
                outcome,
                status,
                {
                    "engine": engine,
                    "analysis": analysis,
                    "operating_point": operating_point,
                },
            ),
            command=outcome.command,
        )
