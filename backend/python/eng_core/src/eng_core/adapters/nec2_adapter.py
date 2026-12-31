"""NEC2 (nec2c / PyNEC) wire, dipole, and Yagi antenna simulation adapter."""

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

C_LIGHT = 299_792_458.0

NEC2_SPEC = ExecutionSpec(
    adapter="nec2",
    domain="rf",
    native_binaries=("nec2c",),
    docker_image=None,
    version_args=("-v",),
    install_hint="Install native nec2c from the official source or an OS package. PyNEC alone is insufficient for this adapter; no verified Docker image is configured.",
    timeout_seconds=120.0,
)


def generate_nec2_deck(
    *,
    antenna_type: str,
    frequency_mhz: float,
    wire_radius_m: float,
    length_m: float | None,
    segments: int,
) -> str:
    """Generate a valid NEC2 card deck for a dipole, monopole, or 3-element Yagi."""
    wavelength = C_LIGHT / (frequency_mhz * 1e6)
    driven_len = length_m if length_m is not None else 0.475 * wavelength
    half = driven_len / 2.0
    mid_seg = max(1, (segments + 1) // 2)

    lines = [
        f"CM eng-core {antenna_type} at {frequency_mhz:g} MHz",
        "CE",
    ]
    if antenna_type == "dipole":
        lines.append(
            f"GW 1 {segments} 0.0 {-half:.6f} 0.0 0.0 {half:.6f} 0.0 {wire_radius_m:.6f}"
        )
    elif antenna_type == "monopole":
        lines.append(
            f"GW 1 {segments} 0.0 0.0 0.0 0.0 0.0 {half:.6f} {wire_radius_m:.6f}"
        )
    elif antenna_type == "yagi":
        refl_half = 0.50 * wavelength / 2.0
        dir_half = 0.44 * wavelength / 2.0
        spacing = 0.20 * wavelength
        lines.append(
            f"GW 1 {segments} 0.0 {-half:.6f} 0.0 0.0 {half:.6f} 0.0 {wire_radius_m:.6f}"
        )
        lines.append(
            f"GW 2 {segments} {-spacing:.6f} {-refl_half:.6f} 0.0 {-spacing:.6f} {refl_half:.6f} 0.0 {wire_radius_m:.6f}"
        )
        lines.append(
            f"GW 3 {segments} {spacing:.6f} {-dir_half:.6f} 0.0 {spacing:.6f} {dir_half:.6f} 0.0 {wire_radius_m:.6f}"
        )
    else:
        raise AdapterError(
            f"Unsupported NEC2 antenna_type {antenna_type!r}; expected dipole, monopole, or yagi"
        )

    lines.extend(
        [
            "GE 0",
            f"EX 0 1 {mid_seg} 0 1.0 0.0",
            f"FR 0 1 0 0 {frequency_mhz:.6f} 0.0",
            "RP 0 37 73 1000 0.0 0.0 5.0 5.0",
            "EN",
        ]
    )
    return "\n".join(lines) + "\n"


def parse_nec2_output(out_text: str, z0_ohm: float = 50.0) -> dict[str, Any]:
    """Parse NEC2 .out text for input impedance, VSWR, return loss, peak gain, and pattern."""
    parsed: dict[str, Any] = {}
    in_impedance = False
    in_pattern = False
    gains: list[float] = []
    pattern_samples: list[dict[str, float]] = []

    for raw_line in out_text.splitlines():
        line = raw_line.strip()
        upper = line.upper()
        if "ANTENNA INPUT PARAMETERS" in upper:
            in_impedance = True
            in_pattern = False
            continue
        if "RADIATION PATTERNS" in upper:
            in_pattern = True
            in_impedance = False
            continue
        if not line:
            continue

        nums = re.findall(
            r"[-+]?\d*\.\d+(?:[eE][-+]?\d+)?|[-+]?\d+(?:[eE][-+]?\d+)?", line
        )
        if in_impedance and len(nums) >= 8:
            # TAG SEG V_re V_im I_re I_im Z_re Z_im ...
            try:
                r_in = float(nums[6])
                x_in = float(nums[7])
                parsed["input_impedance_real_ohm"] = r_in
                parsed["input_impedance_imag_ohm"] = x_in
                z = complex(r_in, x_in)
                gamma = (
                    abs((z - z0_ohm) / (z + z0_ohm)) if abs(z + z0_ohm) > 1e-12 else 1.0
                )
                gamma_clamped = min(gamma, 0.999999)
                parsed["vswr"] = (1.0 + gamma_clamped) / max(1.0 - gamma_clamped, 1e-6)
                parsed["return_loss_db"] = 20.0 * math.log10(max(gamma, 1e-12))
                in_impedance = False
            except ValueError:
                pass
        elif in_pattern and len(nums) >= 5:
            # THETA PHI VERT HORIZ TOTAL ...
            try:
                theta = float(nums[0])
                phi = float(nums[1])
                total_dbi = float(nums[4])
                gains.append(total_dbi)
                pattern_samples.append(
                    {"theta_deg": theta, "phi_deg": phi, "gain_dbi": total_dbi}
                )
            except ValueError:
                pass

    if gains:
        parsed["peak_gain_dbi"] = max(gains)
        parsed["pattern_samples"] = pattern_samples
    return parsed


class AntennaAnalysisAdapter:
    name = "antenna_analysis"
    implementation_name = "nec2"
    version = "0.1.0"
    domain = "rf"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(NEC2_SPEC, backend=backend)  # type: ignore[arg-type]
        return replace(availability, adapter=self.name)

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        z0_ohm = float(
            as_quantity(config.get("z0", {"value": 50.0, "unit": "ohm"}))
            .to("ohm")
            .magnitude
        )
        timeout_seconds = float(
            config.get("timeout_seconds", NEC2_SPEC.timeout_seconds)
        )

        extra_inputs: list[Any] = []
        if config.get("nec_file"):
            nec_path = safe_project_path(context.project_dir, str(config["nec_file"]))
            if not nec_path.is_file():
                raise AdapterError(f"NEC2 deck not found: {config['nec_file']}")
            deck_text = nec_path.read_text(encoding="utf-8")
            extra_inputs.append(
                make_artifact(
                    nec_path, context.project_dir, "nec2-source", "text/plain"
                )
            )
        else:
            antenna_type = str(config.get("antenna_type", "dipole")).lower()
            freq_mhz = float(
                as_quantity(config.get("frequency", {"value": 146.0, "unit": "MHz"}))
                .to("MHz")
                .magnitude
            )
            radius_m = float(
                as_quantity(config.get("wire_radius", {"value": 1.0, "unit": "mm"}))
                .to("m")
                .magnitude
            )
            length_m = (
                float(as_quantity(config["length"]).to("m").magnitude)
                if "length" in config
                else None
            )
            segments = int(config.get("segments", 21))
            deck_text = generate_nec2_deck(
                antenna_type=antenna_type,
                frequency_mhz=freq_mhz,
                wire_radius_m=radius_m,
                length_m=length_m,
                segments=segments,
            )

        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, {"antenna.nec": deck_text})
        inputs = [
            *extra_inputs,
            make_artifact(
                stage_dir / "antenna.nec",
                context.project_dir,
                "nec2-deck",
                "text/plain",
            ),
        ]

        outcome = self.runtime.execute(
            NEC2_SPEC,
            ["-i", "antenna.nec", "-o", "antenna.out"],
            run_dir=context.run_dir,
            work_dir=stage_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            docker_command=["nec2c", "-i", "antenna.nec", "-o", "antenna.out"],
            input_hash=input_hash,
        )
        if not outcome.available:
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
            )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))

        out_path = stage_dir / "antenna.out"
        if not out_path.is_file():
            raise AdapterError("nec2c completed without writing antenna.out")
        parsed = parse_nec2_output(
            out_path.read_text(encoding="utf-8", errors="replace"), z0_ohm=z0_ohm
        )

        metrics: dict[str, Quantity] = {}
        if "input_impedance_real_ohm" in parsed:
            metrics["input_impedance_real"] = Quantity(
                value=round(parsed["input_impedance_real_ohm"], 4), unit="ohm"
            )
        if "input_impedance_imag_ohm" in parsed:
            metrics["input_impedance_imag"] = Quantity(
                value=round(parsed["input_impedance_imag_ohm"], 4), unit="ohm"
            )
        if "vswr" in parsed:
            metrics["vswr"] = Quantity(
                value=round(parsed["vswr"], 4), unit="dimensionless"
            )
        if "return_loss_db" in parsed:
            metrics["return_loss"] = Quantity(
                value=round(parsed["return_loss_db"], 4), unit="dB"
            )
        if "peak_gain_dbi" in parsed:
            metrics["peak_gain"] = Quantity(
                value=round(parsed["peak_gain_dbi"], 4), unit="dBi"
            )

        report_path = context.run_dir / "nec2-report.json"
        report_path.write_text(
            json.dumps(
                {"adapter": self.name, "z0_ohm": z0_ohm, "parsed": parsed}, indent=2
            )
            + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        artifacts = [
            report_artifact,
            make_artifact(out_path, context.project_dir, "nec2-output", "text/plain"),
        ]
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_artifact.path]
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=artifacts,
            inputs=inputs,
            metadata=provenance_metadata(outcome, status, {"z0_ohm": z0_ohm}),
            command=outcome.command,
        )
