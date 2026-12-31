"""Native Python RF network, Touchstone S-parameter, Friis link budget, and receiver cascade adapter.

Uses scikit-rf / SciPy when available and includes a clean NumPy/math implementation
so it works natively out of the box without external binaries.
"""

from __future__ import annotations

import json
import math
from dataclasses import replace
from typing import Any

from ..models import Artifact, Quantity
from ..units import as_quantity
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionOutcome,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    evaluate_adapter_requirements,
    make_artifact,
    native_only_availability,
    provenance_metadata,
    python_package_content,
    safe_project_path,
)

C_LIGHT = 299_792_458.0
K_BOLTZMANN = 1.380649e-23

RF_SPEC = ExecutionSpec(
    adapter="rf_network",
    domain="rf",
    python_packages=("skrf", "scipy", "numpy"),
    docker_image=None,
    install_hint="Built-in NumPy/SciPy RF engine works out of the box; optionally install 'pip install eng-core[rf]' for scikit-rf.",
)


def _to_dbm(value: Any) -> float:
    q = as_quantity(value)
    unit_str = str(q.units).lower()
    if "dbm" in unit_str:
        return float(q.magnitude)
    watts = float(q.to("W").magnitude)
    if watts <= 0:
        raise AdapterError("RF power in watts must be positive")
    return 10.0 * math.log10(watts * 1000.0)


def _to_db(value: Any) -> float:
    q = as_quantity(value)
    return float(q.magnitude)


def parse_touchstone(text: str) -> dict[str, Any]:
    """Parse Touchstone v1 (.s1p or .s2p) ASCII S-parameter files."""
    freq_scale = 1e9  # GHz default per Touchstone spec
    fmt = "MA"
    z0 = 50.0
    freq_hz: list[float] = []
    s11_list: list[complex] = []
    s21_list: list[complex] = []
    s12_list: list[complex] = []
    s22_list: list[complex] = []
    scale_map = {"HZ": 1.0, "KHZ": 1e3, "MHZ": 1e6, "GHZ": 1e9}

    def pair_to_complex(a: float, b: float) -> complex:
        if fmt == "RI":
            return complex(a, b)
        if fmt == "MA":
            rad = math.radians(b)
            return complex(a * math.cos(rad), a * math.sin(rad))
        if fmt == "DB":
            mag = 10.0 ** (a / 20.0)
            rad = math.radians(b)
            return complex(mag * math.cos(rad), mag * math.sin(rad))
        raise AdapterError(f"Unsupported Touchstone format: {fmt}")

    for raw_line in text.splitlines():
        line = raw_line.split("!", 1)[0].strip()
        if not line:
            continue
        if line.startswith("#"):
            tokens = line[1:].upper().split()
            for idx, tok in enumerate(tokens):
                if tok in scale_map:
                    freq_scale = scale_map[tok]
                elif tok in ("DB", "MA", "RI"):
                    fmt = tok
                elif tok == "R" and idx + 1 < len(tokens):
                    z0 = float(tokens[idx + 1])
            continue
        parts = [float(x) for x in line.split()]
        if len(parts) == 3:
            freq_hz.append(parts[0] * freq_scale)
            s11_list.append(pair_to_complex(parts[1], parts[2]))
        elif len(parts) >= 9:
            freq_hz.append(parts[0] * freq_scale)
            s11_list.append(pair_to_complex(parts[1], parts[2]))
            s21_list.append(pair_to_complex(parts[3], parts[4]))
            s12_list.append(pair_to_complex(parts[5], parts[6]))
            s22_list.append(pair_to_complex(parts[7], parts[8]))

    if not freq_hz:
        raise AdapterError("Touchstone file contained no S-parameter data rows")
    return {
        "z0": z0,
        "freq_hz": freq_hz,
        "s11": s11_list,
        "s21": s21_list,
        "s12": s12_list,
        "s22": s22_list,
    }


def analyze_sparameters(
    data: dict[str, Any], target_freq_hz: float | None = None
) -> dict[str, float]:
    """Compute S11 return loss, S21 insertion loss, VSWR, impedance, and -10 dB bandwidth."""
    freqs: list[float] = data["freq_hz"]
    s11: list[complex] = data["s11"]
    s21: list[complex] = data.get("s21", [])
    z0: float = float(data.get("z0", 50.0))

    if target_freq_hz is None:
        center_idx = len(freqs) // 2
    else:
        center_idx = min(
            range(len(freqs)), key=lambda i: abs(freqs[i] - target_freq_hz)
        )

    s11_db = [20.0 * math.log10(max(abs(v), 1e-12)) for v in s11]
    vswr = [
        (1.0 + min(abs(v), 0.999999)) / max(1.0 - min(abs(v), 0.999999), 1e-6)
        for v in s11
    ]
    gamma_c = s11[center_idx]
    z_in = (
        z0 * (1.0 + gamma_c) / (1.0 - gamma_c)
        if abs(1.0 - gamma_c) > 1e-9
        else complex(1e9, 0.0)
    )

    matched_freqs = [f for f, db in zip(freqs, s11_db, strict=False) if db <= -10.0]
    bw_hz = (
        (max(matched_freqs) - min(matched_freqs)) if len(matched_freqs) >= 2 else 0.0
    )

    out = {
        "s11_return_loss_min_db": min(s11_db),
        "s11_at_center_db": s11_db[center_idx],
        "vswr_at_center": vswr[center_idx],
        "vswr_max": max(vswr),
        "input_impedance_real_ohm": z_in.real,
        "input_impedance_imag_ohm": z_in.imag,
        "matched_bandwidth_mhz": bw_hz / 1e6,
    }
    if s21:
        s21_db = [20.0 * math.log10(max(abs(v), 1e-12)) for v in s21]
        out["s21_insertion_loss_at_center_db"] = s21_db[center_idx]
    return out


def compute_friis_link_budget(cfg: dict[str, Any]) -> dict[str, float]:
    """Compute Friis free-space path loss, EIRP, received power, and link margin."""
    tx_power_dbm = _to_dbm(cfg.get("tx_power", {"value": 20.0, "unit": "dBm"}))
    tx_gain_dbi = _to_db(cfg.get("tx_gain", {"value": 2.0, "unit": "dBi"}))
    rx_gain_dbi = _to_db(cfg.get("rx_gain", {"value": 2.0, "unit": "dBi"}))
    tx_loss_db = _to_db(cfg.get("tx_loss", {"value": 0.0, "unit": "dB"}))
    rx_loss_db = _to_db(cfg.get("rx_loss", {"value": 0.0, "unit": "dB"}))
    misc_loss_db = _to_db(cfg.get("misc_loss", {"value": 0.0, "unit": "dB"}))
    freq_hz = float(
        as_quantity(cfg.get("frequency", {"value": 2.45, "unit": "GHz"}))
        .to("Hz")
        .magnitude
    )
    dist_m = float(
        as_quantity(cfg.get("distance", {"value": 100.0, "unit": "m"}))
        .to("m")
        .magnitude
    )
    if freq_hz <= 0 or dist_m <= 0:
        raise AdapterError("Link budget frequency and distance must be positive")

    wavelength = C_LIGHT / freq_hz
    fspl_db = 20.0 * math.log10(4.0 * math.pi * dist_m / wavelength)
    eirp_dbm = tx_power_dbm - tx_loss_db + tx_gain_dbi
    rx_power_dbm = eirp_dbm - fspl_db - misc_loss_db + rx_gain_dbi - rx_loss_db

    out = {
        "free_space_path_loss_db": fspl_db,
        "eirp_dbm": eirp_dbm,
        "received_power_dbm": rx_power_dbm,
    }
    if "rx_sensitivity" in cfg:
        sens_dbm = _to_dbm(cfg["rx_sensitivity"])
        out["link_margin_db"] = rx_power_dbm - sens_dbm
    return out


def compute_receiver_cascade(
    cfg: dict[str, Any], rx_power_dbm: float | None = None
) -> dict[str, float]:
    """Compute Friis cascaded noise figure, total gain, IIP3, noise floor, MDS, and SNR."""
    stages = cfg.get("stages", [])
    if not isinstance(stages, list) or not stages:
        raise AdapterError("Receiver cascade requires a non-empty 'stages' list")

    bw_hz = float(
        as_quantity(cfg.get("bandwidth", {"value": 1.0, "unit": "MHz"}))
        .to("Hz")
        .magnitude
    )
    if bw_hz <= 0.0:
        raise AdapterError(
            f"Receiver cascade 'bandwidth' must be > 0 Hz, got {bw_hz} Hz."
        )
    temp_k = float(
        as_quantity(cfg.get("temperature", {"value": 290.0, "unit": "K"}))
        .to("K")
        .magnitude
    )
    if temp_k <= 0.0:
        raise AdapterError(
            f"Receiver cascade 'temperature' must be > 0 K, got {temp_k} K."
        )
    req_snr_db = _to_db(cfg.get("required_snr", {"value": 10.0, "unit": "dB"}))

    total_gain_db = 0.0
    cum_gain_lin = 1.0
    f_total = 0.0
    inv_iip3_mw = 0.0

    allowed_stage_keys = {
        "name",
        "gain",
        "gain_db",
        "noise_figure",
        "nf_db",
        "iip3",
        "iip3_dbm",
        "description",
    }
    for idx, stage in enumerate(stages):
        if not isinstance(stage, dict):
            raise AdapterError(
                f"Receiver cascade stage[{idx}] must be an object, got {type(stage).__name__}."
            )
        unknown_keys = sorted(set(stage.keys()) - allowed_stage_keys)
        if unknown_keys:
            raise AdapterError(
                f"Receiver cascade stage[{idx}] has unrecognized key(s) {unknown_keys}; "
                f"allowed: {sorted(allowed_stage_keys)}."
            )
        raw_gain = stage.get("gain") if "gain" in stage else stage.get("gain_db", {"value": 0.0, "unit": "dB"})
        raw_nf = stage.get("noise_figure") if "noise_figure" in stage else stage.get("nf_db", {"value": 0.0, "unit": "dB"})
        g_db = float(raw_gain) if isinstance(raw_gain, (int, float)) else _to_db(raw_gain)
        nf_db = float(raw_nf) if isinstance(raw_nf, (int, float)) else _to_db(raw_nf)
        g_lin = 10.0 ** (g_db / 10.0)
        f_lin = 10.0 ** (nf_db / 10.0)
        if idx == 0:
            f_total = f_lin
        else:
            f_total += (f_lin - 1.0) / max(cum_gain_lin, 1e-12)

        raw_iip3 = stage.get("iip3") if "iip3" in stage else stage.get("iip3_dbm")
        if raw_iip3 is not None:
            iip3_dbm = float(raw_iip3) if isinstance(raw_iip3, (int, float)) else _to_dbm(raw_iip3)
            iip3_mw = 10.0 ** (iip3_dbm / 10.0)
            inv_iip3_mw += cum_gain_lin / max(iip3_mw, 1e-12)

        total_gain_db += g_db
        cum_gain_lin *= g_lin

    nf_total_db = 10.0 * math.log10(max(f_total, 1.0))
    thermal_noise_dbm = 10.0 * math.log10(K_BOLTZMANN * temp_k * bw_hz * 1000.0)
    noise_floor_dbm = thermal_noise_dbm + nf_total_db
    mds_dbm = noise_floor_dbm + req_snr_db

    out = {
        "cascade_gain_db": total_gain_db,
        "cascade_noise_figure_db": nf_total_db,
        "noise_floor_dbm": noise_floor_dbm,
        "mds_dbm": mds_dbm,
    }
    if inv_iip3_mw > 0:
        iip3_total_dbm = 10.0 * math.log10(1.0 / inv_iip3_mw)
        out["cascade_iip3_dbm"] = iip3_total_dbm
        out["sfdr_db"] = (2.0 / 3.0) * (iip3_total_dbm - noise_floor_dbm)
    if rx_power_dbm is not None:
        out["output_snr_db"] = rx_power_dbm - noise_floor_dbm
    return out


class RFNetworkAdapter:
    name = "rf_network"
    version = "0.1.0"
    domain = "rf"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        pkg, ver = self.runtime.find_python_package(RF_SPEC)
        availability = native_only_availability(
            adapter=self.name,
            domain=self.domain,
            binary_or_package=pkg or "python-math",
            version=ver or self.version,
            install_hint=RF_SPEC.install_hint,
            backend=backend,
        )
        if not availability.available:
            return availability
        content_path, content_sha256 = (
            python_package_content(pkg) if pkg else (None, None)
        )
        return replace(
            availability,
            content_path=content_path,
            content_sha256=content_sha256,
        )

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        stage_dir = context.run_dir / "stage"
        inputs: list[Artifact] = []
        staged: dict[str, str | bytes] = {
            "rf-config.json": json.dumps(config, indent=2, default=str)
        }

        metrics: dict[str, Quantity] = {}
        report_data: dict[str, Any] = {"adapter": self.name}

        # 1. Touchstone S-parameter analysis
        sparam_res: dict[str, float] | None = None
        if config.get("touchstone") or config.get("touchstone_content"):
            if config.get("touchstone"):
                ts_path = safe_project_path(
                    context.project_dir, str(config["touchstone"])
                )
                if not ts_path.is_file():
                    raise AdapterError(
                        f"Touchstone file not found: {config['touchstone']}"
                    )
                ts_text = ts_path.read_text(encoding="utf-8")
                staged[ts_path.name] = ts_text
                inputs.append(
                    make_artifact(
                        ts_path, context.project_dir, "rf-touchstone", "text/plain"
                    )
                )
            else:
                ts_text = str(config["touchstone_content"])
                staged["inline.s2p"] = ts_text
            target_hz = (
                float(as_quantity(config["target_frequency"]).to("Hz").magnitude)
                if "target_frequency" in config
                else None
            )
            parsed_ts = parse_touchstone(ts_text)
            sparam_res = analyze_sparameters(parsed_ts, target_freq_hz=target_hz)
            report_data["sparameters"] = sparam_res
            metrics["s11_return_loss_min"] = Quantity(
                value=round(sparam_res["s11_return_loss_min_db"], 4), unit="dB"
            )
            metrics["s11_at_center"] = Quantity(
                value=round(sparam_res["s11_at_center_db"], 4), unit="dB"
            )
            metrics["vswr_at_center"] = Quantity(
                value=round(sparam_res["vswr_at_center"], 4), unit="dimensionless"
            )
            metrics["vswr_max"] = Quantity(
                value=round(sparam_res["vswr_max"], 4), unit="dimensionless"
            )
            metrics["input_impedance_real"] = Quantity(
                value=round(sparam_res["input_impedance_real_ohm"], 4), unit="ohm"
            )
            metrics["input_impedance_imag"] = Quantity(
                value=round(sparam_res["input_impedance_imag_ohm"], 4), unit="ohm"
            )
            metrics["matched_bandwidth"] = Quantity(
                value=round(sparam_res["matched_bandwidth_mhz"], 4), unit="MHz"
            )
            if "s21_insertion_loss_at_center_db" in sparam_res:
                metrics["s21_insertion_loss_at_center"] = Quantity(
                    value=round(sparam_res["s21_insertion_loss_at_center_db"], 4),
                    unit="dB",
                )

        # 2. Friis link budget
        rx_power_dbm: float | None = None
        if isinstance(config.get("link_budget"), dict):
            lb = compute_friis_link_budget(config["link_budget"])
            report_data["link_budget"] = lb
            rx_power_dbm = lb["received_power_dbm"]
            metrics["free_space_path_loss"] = Quantity(
                value=round(lb["free_space_path_loss_db"], 4), unit="dB"
            )
            metrics["eirp"] = Quantity(value=round(lb["eirp_dbm"], 4), unit="dBm")
            metrics["received_power"] = Quantity(
                value=round(lb["received_power_dbm"], 4), unit="dBm"
            )
            if "link_margin_db" in lb:
                metrics["link_margin"] = Quantity(
                    value=round(lb["link_margin_db"], 4), unit="dB"
                )

        # 3. Receiver cascade analysis
        if isinstance(config.get("cascade"), dict):
            cas = compute_receiver_cascade(config["cascade"], rx_power_dbm=rx_power_dbm)
            report_data["cascade"] = cas
            metrics["cascade_gain"] = Quantity(
                value=round(cas["cascade_gain_db"], 4), unit="dB"
            )
            metrics["cascade_noise_figure"] = Quantity(
                value=round(cas["cascade_noise_figure_db"], 4), unit="dB"
            )
            metrics["noise_floor"] = Quantity(
                value=round(cas["noise_floor_dbm"], 4), unit="dBm"
            )
            metrics["mds"] = Quantity(value=round(cas["mds_dbm"], 4), unit="dBm")
            if "cascade_iip3_dbm" in cas:
                metrics["cascade_iip3"] = Quantity(
                    value=round(cas["cascade_iip3_dbm"], 4), unit="dBm"
                )
            if "sfdr_db" in cas:
                metrics["sfdr"] = Quantity(value=round(cas["sfdr_db"], 4), unit="dB")
            if "output_snr_db" in cas:
                metrics["output_snr"] = Quantity(
                    value=round(cas["output_snr_db"], 4), unit="dB"
                )

        if not metrics:
            raise AdapterError(
                "rf_network requires at least one of 'touchstone'/'touchstone_content', 'link_budget', or 'cascade'"
            )

        _, input_hash = self.runtime.stage_files(stage_dir, staged)
        inputs.append(
            make_artifact(
                stage_dir / "rf-config.json",
                context.project_dir,
                "rf-config",
                "application/json",
            )
        )

        report_path = context.run_dir / "rf-network-report.json"
        report_path.write_text(
            json.dumps(report_data, indent=2) + "\n", encoding="utf-8"
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_artifact.path]
        )

        avail = self.probe_availability()
        outcome = ExecutionOutcome(
            available=True,
            succeeded=True,
            backend="native",
            command=["python", "-m", "eng_core.adapters.rf_network_adapter"],
            returncode=0,
            tool_version=avail.version,
            input_hash=input_hash,
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=[report_artifact],
            inputs=inputs,
            metadata=provenance_metadata(
                outcome, status, {"engine": avail.binary_or_package}
            ),
            command=outcome.command,
        )
