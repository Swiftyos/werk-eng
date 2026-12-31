"""Analysis Situs (asiExe) adapter for CNC milling/turning & sheet-metal feature recognition."""

from __future__ import annotations

import json
import platform
import sys
from pathlib import Path
from typing import Any

from ..models import Quantity
from ..units import as_quantity
from ..workshop import WorkshopProfile, validate_workshop
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionOutcome,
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
)

ANALYSIS_SITUS_SPEC = ExecutionSpec(
    adapter="analysis_situs",
    domain="manufacturing",
    native_binaries=("asiExe", "asiExe.sh"),
    docker_image=None,
    version_args=("-v",),
    install_hint=(
        "Analysis Situs (asiExe) is unsupported on macOS and arm64 "
        "(official Linux 2025.2 AppImage is x86-64 only); commercial cnc-perform/sm-perform "
        "commands and output schemas are not validated."
    ),
    timeout_seconds=300.0,
)


def _host_platform_supported() -> tuple[bool, str | None]:
    os_name = sys.platform.lower()
    arch = ExecutionRuntime._normalize_arch(platform.machine())
    if os_name != "linux" or arch != "amd64":
        return (
            False,
            f"Analysis Situs is unsupported on {os_name}/{arch}: official macOS builds do not exist "
            "and the verified Linux 2025.2 AppImage is x86-64 (linux/amd64) only.",
        )
    return True, None


def generate_analysis_situs_tcl(
    *,
    step_filename: str,
    mode: str = "cnc",
    output_json: str = "analysis-situs-output.json",
) -> str:
    """Reject unvalidated commercial CNC/sheet-metal Tcl command generation."""
    raise AdapterError(
        f"Analysis Situs commercial feature-recognition commands (cnc-perform / sm-perform) "
        f"for mode={mode!r} on {step_filename!r} -> {output_json!r} are not validated or supported."
    )


def evaluate_analysis_situs_report(
    raw: dict[str, Any],
    *,
    mode: str,
    endmill_diameter_mm: float,
    min_wall_mm: float,
    max_pocket_ld: float,
    max_drill_ld: float,
    min_bend_radius_mm: float,
) -> tuple[dict[str, Quantity], list[dict[str, Any]]]:
    """Evaluate parsed Analysis Situs CNC/sheet-metal JSON against workshop limits."""
    findings: list[dict[str, Any]] = []
    min_corner_radius = float(
        raw.get("min_internal_corner_radius_mm", endmill_diameter_mm)
    )
    max_pocket_ratio = float(raw.get("max_pocket_ld_ratio", 0.0))
    undercuts = int(raw.get("undercut_count", 0))
    thin_wall_mm = float(raw.get("min_wall_thickness_mm", min_wall_mm))
    max_drill_ratio = float(raw.get("max_drill_ld_ratio", 0.0))
    bend_relief_issues = int(raw.get("bend_relief_issues", 0))
    min_bend_r = float(raw.get("min_bend_radius_mm", min_bend_radius_mm))

    req_corner_r = 0.5 * endmill_diameter_mm
    corner_margin = min_corner_radius - req_corner_r
    findings.append(
        {
            "id": "cnc:internal_corner_radius",
            "category": "internal_corner_radius",
            "severity": "pass" if corner_margin >= 0 else "fail",
            "feature_id": "min_internal_corner_radius",
            "margin": {"value": round(corner_margin, 4), "unit": "mm"},
            "message": f"Min internal corner radius {min_corner_radius:.3f} mm vs endmill radius {req_corner_r:.3f} mm.",
        }
    )

    pocket_margin = max_pocket_ld - max_pocket_ratio
    findings.append(
        {
            "id": "cnc:pocket_ld_ratio",
            "category": "pocket_depth",
            "severity": "pass"
            if pocket_margin >= 0
            else ("warn" if max_pocket_ratio <= max_pocket_ld * 1.25 else "fail"),
            "feature_id": "deep_pocket",
            "margin": {"value": round(pocket_margin, 3), "unit": "dimensionless"},
            "message": f"Max pocket L:D ratio {max_pocket_ratio:.2f} (limit {max_pocket_ld:.2f}).",
        }
    )

    findings.append(
        {
            "id": "cnc:undercuts",
            "category": "undercut",
            "severity": "pass" if undercuts == 0 else "fail",
            "feature_id": "undercuts",
            "margin": {"value": -undercuts, "unit": "count"},
            "message": f"Detected {undercuts} undercut feature(s) requiring 5-axis or re-fixturing.",
        }
    )

    wall_margin = thin_wall_mm - min_wall_mm
    findings.append(
        {
            "id": "cnc:thin_wall",
            "category": "wall_thickness",
            "severity": "pass" if wall_margin >= 0 else "fail",
            "feature_id": "min_wall",
            "margin": {"value": round(wall_margin, 4), "unit": "mm"},
            "message": f"Min wall thickness {thin_wall_mm:.3f} mm (limit {min_wall_mm:.3f} mm).",
        }
    )

    drill_margin = max_drill_ld - max_drill_ratio
    findings.append(
        {
            "id": "cnc:drill_depth",
            "category": "drill_depth",
            "severity": "pass" if drill_margin >= 0 else "warn",
            "feature_id": "deep_hole",
            "margin": {"value": round(drill_margin, 3), "unit": "dimensionless"},
            "message": f"Max drill depth L:D ratio {max_drill_ratio:.2f} (limit {max_drill_ld:.2f}).",
        }
    )

    if mode == "sheet_metal":
        bend_margin = min_bend_r - min_bend_radius_mm
        findings.append(
            {
                "id": "sheet_metal:bend_radius",
                "category": "bend_radius",
                "severity": "pass" if bend_margin >= 0 else "fail",
                "feature_id": "min_bend_radius",
                "margin": {"value": round(bend_margin, 4), "unit": "mm"},
                "message": f"Min sheet-metal bend radius {min_bend_r:.3f} mm (limit {min_bend_radius_mm:.3f} mm).",
            }
        )
        findings.append(
            {
                "id": "sheet_metal:bend_reliefs",
                "category": "bend_relief",
                "severity": "pass" if bend_relief_issues == 0 else "fail",
                "feature_id": "bend_reliefs",
                "margin": {"value": -bend_relief_issues, "unit": "count"},
                "message": f"Detected {bend_relief_issues} missing/insufficient sheet-metal bend relief(s).",
            }
        )

    fail_count = sum(1 for f in findings if f["severity"] == "fail")
    warn_count = sum(1 for f in findings if f["severity"] == "warn")
    metrics: dict[str, Quantity] = {
        "min_internal_corner_radius": Quantity(
            value=round(min_corner_radius, 4), unit="mm"
        ),
        "max_pocket_ld_ratio": Quantity(
            value=round(max_pocket_ratio, 3), unit="dimensionless"
        ),
        "undercut_count": Quantity(value=undercuts, unit="count"),
        "min_wall_thickness": Quantity(value=round(thin_wall_mm, 4), unit="mm"),
        "max_drill_ld_ratio": Quantity(
            value=round(max_drill_ratio, 3), unit="dimensionless"
        ),
        "bend_relief_issues": Quantity(value=bend_relief_issues, unit="count"),
        "fail_findings": Quantity(value=fail_count, unit="count"),
        "warn_findings": Quantity(value=warn_count, unit="count"),
    }
    return metrics, findings


class FeatureBasedDfmAdapter:
    """Headless Analysis Situs adapter for CNC & sheet-metal DFM feature recognition."""

    name = "feature_based_dfm"
    implementation_name = "analysis_situs"
    version = "0.1.0"
    domain = "manufacturing"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        if backend not in ("auto", "native", "docker"):
            raise ValueError(
                f"Unsupported backend {backend!r}; expected 'auto', 'native', or 'docker'"
            )
        _, platform_reason = _host_platform_supported()
        validation_reason = (
            "No verified Analysis Situs CNC/sheet-metal execution backend is configured: "
            "commercial cnc-perform/sm-perform commands and output schemas are not validated, "
            "and no Docker image is trusted."
        )
        unavailable_reason = (
            f"{platform_reason} {validation_reason}"
            if platform_reason
            else validation_reason
        )
        return AdapterAvailability(
            adapter=self.name,
            domain=ANALYSIS_SITUS_SPEC.domain,
            available=False,
            backend="unavailable",
            binary_or_package=ANALYSIS_SITUS_SPEC.native_binaries[0],
            version=None,
            docker_image=None,
            install_hint=ANALYSIS_SITUS_SPEC.install_hint,
            unavailable_reason=unavailable_reason,
        )

    def _cnc_limits(self, workshop: WorkshopProfile | None) -> tuple[float, float]:
        endmill_mm, min_wall_mm = 3.0, 0.8
        if workshop is not None:
            for fab in workshop.fabrication:
                if fab.process in ("cnc_mill", "cnc_lathe", "sheet_metal", "laser_cut"):
                    if fab.tool_diameter is not None:
                        endmill_mm = float(
                            as_quantity(fab.tool_diameter).to("mm").magnitude
                        )
                    if fab.min_wall_thickness is not None:
                        min_wall_mm = float(
                            as_quantity(fab.min_wall_thickness).to("mm").magnitude
                        )
                    break
        return endmill_mm, min_wall_mm

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        mode = str(config.get("mode", "cnc")).lower()
        if mode not in ("cnc", "sheet_metal"):
            raise AdapterError(
                f"Unsupported analysis_situs mode {mode!r}; expected cnc or sheet_metal"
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

        ws_endmill, ws_wall = self._cnc_limits(workshop)
        endmill_mm = float(
            as_quantity(
                config.get("endmill_diameter", {"value": ws_endmill, "unit": "mm"})
            )
            .to("mm")
            .magnitude
        )
        min_wall_mm = float(
            as_quantity(
                config.get("min_wall_thickness", {"value": ws_wall, "unit": "mm"})
            )
            .to("mm")
            .magnitude
        )
        max_pocket_ld = float(config.get("max_pocket_ld_ratio", 4.0))
        max_drill_ld = float(config.get("max_drill_ld_ratio", 6.0))
        min_bend_r = float(
            as_quantity(config.get("min_bend_radius", {"value": 1.0, "unit": "mm"}))
            .to("mm")
            .magnitude
        )
        timeout_seconds = float(
            config.get("timeout_seconds", ANALYSIS_SITUS_SPEC.timeout_seconds)
        )

        raw_input = config.get("input_file")
        step_path = (
            safe_project_path(context.project_dir, str(raw_input))
            if raw_input
            else context.project_dir / "artifacts" / "latest" / "assembly.step"
        )
        if not step_path.is_file():
            raise AdapterError(
                f"Analysis Situs STEP input not found: {raw_input or step_path.name}"
            )

        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(
            stage_dir,
            {step_path.name: step_path.read_bytes()},
        )
        inputs = [
            make_artifact(
                step_path, context.project_dir, "step-input", "application/step"
            ),
        ]

        availability = self.probe_availability(backend=backend)
        if not availability.available:
            outcome = ExecutionOutcome(
                available=False,
                succeeded=False,
                backend="unavailable",
                input_hash=input_hash,
                docker_image=None,
                unavailable_reason=availability.unavailable_reason
                or "Analysis Situs (asiExe) is unavailable on this platform.",
                install_hint=ANALYSIS_SITUS_SPEC.install_hint,
            )
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
                {"mode": mode},
            )

        # Even if asiExe were present on linux/amd64, do not claim unvalidated commercial
        # cnc-perform / sm-perform commands or their output schema are supported.
        tcl = generate_analysis_situs_tcl(step_filename=step_path.name, mode=mode)
        _, input_hash = self.runtime.stage_files(
            stage_dir,
            {step_path.name: step_path.read_bytes(), "run_dfm.tcl": tcl},
        )
        inputs.append(
            make_artifact(
                stage_dir / "run_dfm.tcl",
                context.project_dir,
                "analysis-situs-script",
                "text/plain",
            )
        )
        outcome = self.runtime.execute(
            ANALYSIS_SITUS_SPEC,
            ["/runscript=run_dfm.tcl"],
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
                {"mode": mode},
            )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))

        raw_out_path = stage_dir / "analysis-situs-output.json"
        raw_data = read_json_report(raw_out_path, self.name, outcome)

        metrics, findings = evaluate_analysis_situs_report(
            raw_data,
            mode=mode,
            endmill_diameter_mm=endmill_mm,
            min_wall_mm=min_wall_mm,
            max_pocket_ld=max_pocket_ld,
            max_drill_ld=max_drill_ld,
            min_bend_radius_mm=min_bend_r,
        )

        prov = provenance_metadata(outcome, "unverified", {"mode": mode})
        report_path = context.run_dir / "analysis-situs-report.json"
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    "mode": mode,
                    "raw": raw_data,
                    "findings": findings,
                    "provenance": prov,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        report_art = make_artifact(
            report_path,
            context.project_dir,
            "analysis-situs-report",
            "application/json",
        )
        artifacts = [
            report_art,
            make_artifact(
                raw_out_path,
                context.project_dir,
                "analysis-situs-raw",
                "application/json",
            ),
        ]
        if outcome.stdout_path and outcome.stdout_path.is_file():
            artifacts.append(
                make_artifact(
                    outcome.stdout_path,
                    context.project_dir,
                    "solver-stdout",
                    "text/plain",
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
            metadata=provenance_metadata(
                outcome, verification_status, {"mode": mode, "findings": findings}
            ),
            command=outcome.command,
        )
