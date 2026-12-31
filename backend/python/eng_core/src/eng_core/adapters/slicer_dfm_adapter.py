"""Headless FDM slicer dry-run adapter (orca-slicer / prusa-slicer + optional trimesh check)."""

from __future__ import annotations

import importlib.util
import json
import re
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..models import Quantity
from ..units import as_quantity
from ..workshop import WorkshopProfile, validate_workshop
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

SLICER_DFM_SPEC = ExecutionSpec(
    adapter="slicer_dfm",
    domain="manufacturing",
    native_binaries=(
        "orca-slicer",
        "prusa-slicer",
        "prusaslicer",
        "/Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer",
    ),
    docker_image=None,
    version_args=("--help",),
    install_hint=(
        "Install PrusaSlicer (prusa-slicer or /Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer) "
        "or OrcaSlicer (orca-slicer) CLI."
    ),
    timeout_seconds=300.0,
)


def _parse_duration_seconds(text: str) -> float:
    """Parse slicer time strings like '1h 23m 45s' or '42m 10s' into seconds."""
    total = 0.0
    for val, unit in re.findall(r"(\d+(?:\.\d+)?)\s*([dhms])", text.lower()):
        n = float(val)
        if unit == "d":
            total += n * 86400.0
        elif unit == "h":
            total += n * 3600.0
        elif unit == "m":
            total += n * 60.0
        else:
            total += n
    return total


def parse_gcode_metadata(gcode_text: str) -> dict[str, float]:
    """Extract filament mass, length, volume, print time, support volume, overhang, bridge, and layers."""
    parsed: dict[str, float] = {}
    m_mass = re.search(
        r";\s*filament\s+used\s*\[g\]\s*=\s*([0-9.]+)", gcode_text, re.IGNORECASE
    )
    if not m_mass:
        m_mass = re.search(
            r"(?:total\s+)?filament\s+used\s*\[g\]\s*=\s*([0-9.]+)",
            gcode_text,
            re.IGNORECASE,
        )
    if m_mass:
        parsed["filament_mass_g"] = float(m_mass.group(1))
    m_vol = re.search(
        r"filament\s+used\s*\[cm3\]\s*=\s*([0-9.]+)", gcode_text, re.IGNORECASE
    )
    if m_vol:
        parsed["filament_volume_cm3"] = float(m_vol.group(1))
    m_len = re.search(
        r"filament\s+used\s*\[mm\]\s*=\s*([0-9.]+)", gcode_text, re.IGNORECASE
    )
    if m_len:
        parsed["filament_length_mm"] = float(m_len.group(1))
    m_time = re.search(
        r"estimated\s+printing\s+time[^=]*=\s*([^\n;]+)", gcode_text, re.IGNORECASE
    )
    if m_time:
        parsed["print_time_s"] = _parse_duration_seconds(m_time.group(1))
    m_sup = re.search(
        r"support\s+volume\s*\[mm3\]\s*=\s*([0-9.]+)", gcode_text, re.IGNORECASE
    )
    if m_sup:
        parsed["support_volume_mm3"] = float(m_sup.group(1))
    m_oh = re.search(
        r"overhang\s+area\s*\[mm2\]\s*=\s*([0-9.]+)", gcode_text, re.IGNORECASE
    )
    if m_oh:
        parsed["overhang_area_mm2"] = float(m_oh.group(1))
    m_br = re.search(
        r"max\s+bridge\s+span\s*\[mm\]\s*=\s*([0-9.]+)", gcode_text, re.IGNORECASE
    )
    if m_br:
        parsed["max_bridge_span_mm"] = float(m_br.group(1))
    m_layers = re.search(
        r"total\s+layers?\s*(?:count|number)?\s*[:=]\s*(\d+)",
        gcode_text,
        re.IGNORECASE,
    )
    if m_layers:
        parsed["layer_count"] = float(int(m_layers.group(1)))
    else:
        layer_changes = len(
            re.findall(r"^;\s*LAYER_CHANGE\b", gcode_text, re.MULTILINE)
        )
        if layer_changes > 0:
            parsed["layer_count"] = float(layer_changes)
        else:
            cura_layers = len(
                re.findall(r"^;\s*LAYER:\s*\d+", gcode_text, re.MULTILINE)
            )
            if cura_layers > 0:
                parsed["layer_count"] = float(cura_layers)
    return parsed


def check_mesh_manifold(mesh_path: Path) -> dict[str, Any]:
    """Check watertightness with trimesh when installed; otherwise report skipped."""
    if importlib.util.find_spec("trimesh") is None:
        return {"checked": False, "is_watertight": None, "non_manifold_edges": 0}
    import trimesh

    mesh = trimesh.load(str(mesh_path), force="mesh")
    is_wt = bool(getattr(mesh, "is_watertight", False))
    return {
        "checked": True,
        "is_watertight": is_wt,
        "non_manifold_edges": 0 if is_wt else 1,
    }


class FdmDfmAdapter:
    """Headless FDM slicer dry-run adapter against workshop.yaml printer capabilities."""

    name = "fdm_dfm"
    implementation_name = "slicer_dfm"
    version = "0.1.0"
    domain = "manufacturing"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(
            SLICER_DFM_SPEC, backend=validate_backend(backend)
        )
        return replace(availability, adapter=self.name)

    def _fdm_limits(self, workshop: WorkshopProfile | None) -> dict[str, float]:
        limits = {"max_bridge_mm": 15.0, "max_overhang_deg": 55.0}
        if workshop is not None:
            for fab in workshop.fabrication:
                if fab.process == "fdm":
                    if fab.max_overhang_angle is not None:
                        limits["max_overhang_deg"] = float(
                            as_quantity(fab.max_overhang_angle).to("deg").magnitude
                        )
                    break
        return limits

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        timeout_seconds = float(
            config.get("timeout_seconds", SLICER_DFM_SPEC.timeout_seconds)
        )

        workshop = context.workshop
        if workshop is None and (
            context.parameters.get("workshop_path") or config.get("workshop_path")
        ):
            ws_path = (
                Path(
                    str(
                        context.parameters.get("workshop_path")
                        or config["workshop_path"]
                    )
                )
                .expanduser()
                .resolve()
            )
            workshop, report = validate_workshop(ws_path)
            if workshop is None or not report.valid:
                raise AdapterError(f"Invalid workshop profile: {ws_path}")

        raw_input = config.get("input_file")
        mesh_path = (
            safe_project_path(context.project_dir, str(raw_input))
            if raw_input
            else context.project_dir / "artifacts" / "latest" / "assembly.stl"
        )
        if not mesh_path.is_file():
            raise AdapterError(
                f"slicer_dfm mesh input not found: {raw_input or mesh_path.name}"
            )

        manifold = check_mesh_manifold(mesh_path)
        layer_height_mm = float(
            as_quantity(config.get("layer_height", {"value": 0.2, "unit": "mm"}))
            .to("mm")
            .magnitude
        )
        staged_files: dict[str, str | bytes] = {mesh_path.name: mesh_path.read_bytes()}
        inputs = [
            make_artifact(mesh_path, context.project_dir, "mesh-input", "model/stl")
        ]

        cli_args: list[str] = ["--export-gcode", f"--layer-height={layer_height_mm}"]

        config_file_raw = config.get("config_file")
        if config_file_raw:
            cfg_path = safe_project_path(context.project_dir, str(config_file_raw))
            if not cfg_path.is_file():
                raise AdapterError(
                    f"slicer_dfm config_file not found: {config_file_raw}"
                )
            staged_files[cfg_path.name] = cfg_path.read_bytes()
            inputs.append(
                make_artifact(
                    cfg_path, context.project_dir, "slicer-config", "text/plain"
                )
            )
            cli_args.extend(["--load", cfg_path.name])

        printer_profile = config.get("printer_profile")
        print_profile = config.get("print_profile")
        material_profile = config.get("material_profile") or config.get(
            "filament_profile"
        )
        if printer_profile:
            cli_args.extend(["--printer-profile", str(printer_profile)])
        if print_profile:
            cli_args.extend(["--print-profile", str(print_profile)])
        if material_profile:
            cli_args.extend(["--material-profile", str(material_profile)])

        # Pin explicit filament density/diameter when no external profile/config supplies them
        # so PrusaSlicer computes reproducible filament mass [g] rather than 0.00 g.
        has_external_filament = bool(config_file_raw or material_profile)
        if "filament_density" in config or not has_external_filament:
            density = float(config.get("filament_density", 1.24))
            cli_args.append(f"--filament-density={density}")
        if "filament_diameter" in config or not has_external_filament:
            filament_d = float(
                as_quantity(
                    config.get("filament_diameter", {"value": 1.75, "unit": "mm"})
                )
                .to("mm")
                .magnitude
            )
            cli_args.append(f"--filament-diameter={filament_d}")
        if "nozzle_diameter" in config:
            nozzle_d = float(as_quantity(config["nozzle_diameter"]).to("mm").magnitude)
            cli_args.append(f"--nozzle-diameter={nozzle_d}")

        cli_args.extend(["--output", "dryrun.gcode", mesh_path.name])
        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, staged_files)

        outcome = self.runtime.execute(
            SLICER_DFM_SPEC,
            cli_args,
            run_dir=context.run_dir,
            work_dir=stage_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            input_hash=input_hash,
        )
        if not outcome.available:
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
                {"manifold": manifold},
            )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))

        gcode_path = stage_dir / "dryrun.gcode"
        summary_json_path = stage_dir / "slicer-summary.json"
        if not gcode_path.is_file() and not summary_json_path.is_file():
            raise AdapterError(
                "Slicer completed without writing dryrun.gcode or slicer-summary.json"
            )

        gcode_text = (
            gcode_path.read_text(encoding="utf-8", errors="replace")
            if gcode_path.is_file()
            else ""
        )
        parsed = parse_gcode_metadata(gcode_text + "\n" + outcome.stdout)

        if summary_json_path.is_file():
            parsed.update(read_json_report(summary_json_path, self.name, outcome))

        limits = self._fdm_limits(workshop)
        max_bridge_limit = float(
            as_quantity(
                config.get(
                    "max_bridge_span", {"value": limits["max_bridge_mm"], "unit": "mm"}
                )
            )
            .to("mm")
            .magnitude
        )
        findings: list[dict[str, Any]] = []

        if manifold["checked"]:
            findings.append(
                {
                    "id": "slicer:manifold",
                    "category": "mesh_manifold",
                    "severity": "pass" if manifold["is_watertight"] else "fail",
                    "feature_id": mesh_path.name,
                    "margin": {
                        "value": 0 if manifold["is_watertight"] else -1,
                        "unit": "count",
                    },
                    "message": "Mesh is watertight."
                    if manifold["is_watertight"]
                    else "Mesh has non-manifold/open edges.",
                }
            )

        bridge_mm = float(parsed.get("max_bridge_span_mm", 0.0))
        findings.append(
            {
                "id": "slicer:bridge_span",
                "category": "bridge_span",
                "severity": "pass" if bridge_mm <= max_bridge_limit else "warn",
                "feature_id": "max_bridge_span",
                "margin": {
                    "value": round(max_bridge_limit - bridge_mm, 3),
                    "unit": "mm",
                },
                "message": f"Max bridge span {bridge_mm:.2f} mm (limit {max_bridge_limit:.2f} mm).",
            }
        )

        support_vol = float(parsed.get("support_volume_mm3", 0.0))
        overhang_area = float(parsed.get("overhang_area_mm2", 0.0))
        findings.append(
            {
                "id": "slicer:supports",
                "category": "support_material",
                "severity": "pass" if support_vol == 0 else "warn",
                "feature_id": "support_volume",
                "margin": {"value": round(-support_vol, 3), "unit": "mm**3"},
                "message": f"Estimated support volume {support_vol:.2f} mm^3, overhang area {overhang_area:.2f} mm^2.",
            }
        )

        metrics: dict[str, Quantity] = {
            "filament_mass": Quantity(
                value=round(float(parsed.get("filament_mass_g", 0.0)), 4), unit="g"
            ),
            "filament_length": Quantity(
                value=round(float(parsed.get("filament_length_mm", 0.0)), 3), unit="mm"
            ),
            "print_time": Quantity(
                value=round(float(parsed.get("print_time_s", 0.0)), 2), unit="s"
            ),
            "support_volume": Quantity(value=round(support_vol, 3), unit="mm**3"),
            "overhang_area": Quantity(value=round(overhang_area, 3), unit="mm**2"),
            "max_bridge_span": Quantity(value=round(bridge_mm, 3), unit="mm"),
            "layer_count": Quantity(
                value=int(parsed.get("layer_count", 0)), unit="count"
            ),
            "fail_findings": Quantity(
                value=sum(1 for f in findings if f["severity"] == "fail"), unit="count"
            ),
            "warn_findings": Quantity(
                value=sum(1 for f in findings if f["severity"] == "warn"), unit="count"
            ),
        }

        prov = provenance_metadata(outcome, "unverified")
        report_path = context.run_dir / "slicer-dfm-report.json"
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    "parsed": parsed,
                    "manifold": manifold,
                    "findings": findings,
                    "provenance": prov,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        report_art = make_artifact(
            report_path, context.project_dir, "slicer-dfm-report", "application/json"
        )
        artifacts = [report_art]
        if gcode_path.is_file():
            artifacts.append(
                make_artifact(
                    gcode_path, context.project_dir, "gcode-dryrun", "text/plain"
                )
            )

        req_results, verification_status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_art.path]
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=req_results,
            artifacts=artifacts,
            inputs=inputs,
            metadata={
                "available": True,
                **provenance_metadata(outcome, verification_status),
            },
            command=outcome.command,
        )
