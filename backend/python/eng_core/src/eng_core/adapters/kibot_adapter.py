"""Headless KiBot adapter for PCB fab-rule DFM, ERC/DRC preflights, and reflow checks."""

from __future__ import annotations

import json
import re
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..models import Quantity
from ..units import as_quantity
from ..workshop import WorkshopProfile, validate_workshop
from .base import AdapterContext, AdapterError, AdapterResult
from .kicad_adapter import (
    DEFAULT_MAX_DIAGNOSTICS,
    extract_kicad_drc_diagnostics,
    extract_kicad_erc_diagnostics,
    stage_kicad_project_companions,
    summarize_kicad_diagnostics,
)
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

# Official KiBot image index sha256:cb99320181b81c9b05a2b16ef276c96c3127e1dba192ceffbd9d67650d86870b
# provides linux/amd64 only (plus attestation), so it is gated to linux/amd64.
KIBOT_DOCKER_IMAGE = (
    "ghcr.io/inti-cmnb/kicad8_auto_full"
    "@sha256:cb99320181b81c9b05a2b16ef276c96c3127e1dba192ceffbd9d67650d86870b"
)

KIBOT_SPEC = ExecutionSpec(
    adapter="kibot",
    domain="electronics",
    native_binaries=("kibot",),
    docker_image=KIBOT_DOCKER_IMAGE,
    docker_platforms=("linux/amd64",),
    version_args=("--version",),
    install_hint=(
        "Install kibot natively with KiCad pcbnew/kicad-cli, or on linux/amd64 pull "
        f"{KIBOT_DOCKER_IMAGE}."
    ),
    timeout_seconds=300.0,
)

# KiBot exit codes that indicate rule violations were detected while still writing reports:
#   5 = DRC_ERROR, 10 = ERC_ERROR
KIBOT_VIOLATION_EXIT_CODES = frozenset({5, 10})

_TRACE_SPACE_TYPES = frozenset(
    {
        "clearance",
        "track_width",
        "shorting_items",
        "copper_edge_clearance",
        "copper_sliver",
        "hole_clearance",
        "track_dangling",
        "via_dangling",
        "microvia_drill_out_of_range",
        "diff_pair_gap_out_of_range",
        "isolated_copper",
    }
)
_ANNULAR_RING_TYPES = frozenset(
    {
        "annular_width",
        "via_annular_width",
        "pth_annular_width",
        "npth_annular_width",
    }
)
_SOLDER_MASK_TYPES = frozenset(
    {
        "solder_mask_bridge",
        "silk_over_copper",
        "solder_mask_sliver",
    }
)
_COURTYARD_TYPES = frozenset(
    {
        "courtyards_overlap",
        "courtyard_overlap",
        "footprint_overlap",
    }
)


def generate_kibot_yaml(
    *,
    run_erc: bool = True,
    run_drc: bool = True,
    min_trace_mm: float = 0.127,
    min_clearance_mm: float = 0.127,
    min_annular_ring_mm: float = 0.13,
    min_solder_mask_sliver_mm: float = 0.1,
) -> str:
    """Generate a KiBot 1.9+ / KiCad 8+ YAML preflight configuration with JSON reports."""
    preflight_lines: list[str] = ["preflight:"]
    if run_erc:
        preflight_lines.extend(
            [
                "  erc:",
                "    enabled: true",
                "    format: JSON",
                "    dont_stop: true",
            ]
        )
    if run_drc:
        preflight_lines.extend(
            [
                "  drc:",
                "    enabled: true",
                "    format: JSON",
                "    ignore_unconnected: false",
                "    dont_stop: true",
                "  check_zone_fills: true",
            ]
        )
    return (
        "kibot:\n"
        "  version: 1\n\n" + "\n".join(preflight_lines) + "\n\n"
        "global:\n"
        "  output: '%f-%i.%x'\n\n"
        "# Numeric fabrication rule targets (enforced against workshop.yaml):\n"
        f"#   min_trace_mm: {min_trace_mm}\n"
        f"#   min_clearance_mm: {min_clearance_mm}\n"
        f"#   min_annular_ring_mm: {min_annular_ring_mm}\n"
        f"#   min_solder_mask_sliver_mm: {min_solder_mask_sliver_mm}\n"
    )


def _classify_drc_type(vtype: str, counts: dict[str, int]) -> None:
    key = vtype.strip().lower()
    if key in _TRACE_SPACE_TYPES:
        counts["trace_space_violations"] += 1
    elif key in _ANNULAR_RING_TYPES:
        counts["annular_ring_violations"] += 1
    elif key in _SOLDER_MASK_TYPES:
        counts["solder_mask_slivers"] += 1
    elif key in _COURTYARD_TYPES:
        counts["courtyard_collisions"] += 1


def parse_kicad_drc_json(payload: dict[str, Any]) -> dict[str, Any]:
    """Parse a KiCad drc.v1.json report produced by KiBot / kicad-cli."""
    violations = payload.get("violations")
    unconnected = payload.get("unconnected_items")
    parity = payload.get("schematic_parity")
    if not isinstance(violations, list):
        raise AdapterError("KiCad DRC JSON report is missing a 'violations' list")

    counts = {
        "drc_errors": 0,
        "drc_warnings": 0,
        "unconnected_pads": len(unconnected) if isinstance(unconnected, list) else 0,
        "trace_space_violations": 0,
        "annular_ring_violations": 0,
        "solder_mask_slivers": 0,
        "courtyard_collisions": 0,
    }
    for item in violations:
        if not isinstance(item, dict):
            continue
        sev = str(item.get("severity", "error")).strip().lower()
        vtype = str(item.get("type", "")).strip().lower()
        if sev == "error":
            counts["drc_errors"] += 1
            _classify_drc_type(vtype, counts)
        elif sev == "warning":
            counts["drc_warnings"] += 1

    if isinstance(unconnected, list):
        counts["drc_errors"] += len(unconnected)
    if isinstance(parity, list):
        for item in parity:
            if (
                isinstance(item, dict)
                and str(item.get("severity", "error")).lower() == "error"
            ):
                counts["drc_errors"] += 1
    return counts


def parse_kicad_drc_text(text: str) -> dict[str, Any]:
    """Parse a KiCad/KiBot text DRC report (*-drc.txt)."""
    if "** Drc report" not in text and "DRC violations" not in text:
        raise AdapterError("Unrecognized KiCad DRC text report format")

    counts = {
        "drc_errors": 0,
        "drc_warnings": 0,
        "unconnected_pads": 0,
        "trace_space_violations": 0,
        "annular_ring_violations": 0,
        "solder_mask_slivers": 0,
        "courtyard_collisions": 0,
    }

    m_unconn = re.search(
        r"\*\*\s*Found\s+(\d+)\s+unconnected\s+pads?\s*\*\*", text, re.IGNORECASE
    )
    if m_unconn:
        counts["unconnected_pads"] = int(m_unconn.group(1))

    # Match individual violation blocks: [type]: description \n    ; error|warning
    block_matches = re.findall(
        r"^\[([a-zA-Z0-9_]+)\]:[^\n]*\n\s*;\s*(error|warning|exclusion)\b",
        text,
        flags=re.MULTILINE | re.IGNORECASE,
    )
    if block_matches:
        for vtype, sev in block_matches:
            sev_l = sev.lower()
            if sev_l == "error":
                counts["drc_errors"] += 1
                _classify_drc_type(vtype, counts)
            elif sev_l == "warning":
                counts["drc_warnings"] += 1
    else:
        m_viol = re.search(
            r"\*\*\s*Found\s+(\d+)\s+DRC\s+violations?\s*\*\*", text, re.IGNORECASE
        )
        if m_viol:
            counts["drc_errors"] += int(m_viol.group(1))

    counts["drc_errors"] += counts["unconnected_pads"]
    return counts


def parse_kicad_erc_json(payload: dict[str, Any]) -> dict[str, Any]:
    """Parse a KiCad erc.v1.json report produced by KiBot / kicad-cli."""
    violations: list[dict[str, Any]] = []
    if isinstance(payload.get("sheets"), list):
        for sheet in payload["sheets"]:
            if isinstance(sheet, dict) and isinstance(sheet.get("violations"), list):
                violations.extend(v for v in sheet["violations"] if isinstance(v, dict))
    elif isinstance(payload.get("violations"), list):
        violations.extend(v for v in payload["violations"] if isinstance(v, dict))
    else:
        raise AdapterError("KiCad ERC JSON report is missing 'sheets' or 'violations'")

    erc_errors = 0
    erc_warnings = 0
    for item in violations:
        sev = str(item.get("severity", "error")).strip().lower()
        if sev == "error":
            erc_errors += 1
        elif sev == "warning":
            erc_warnings += 1
    return {"erc_errors": erc_errors, "erc_warnings": erc_warnings}


def parse_kicad_erc_text(text: str) -> dict[str, Any]:
    """Parse a KiCad/KiBot text ERC report (*-erc.txt)."""
    if "ERC report" not in text and "ERC messages" not in text:
        raise AdapterError("Unrecognized KiCad ERC text report format")

    m_summary = re.search(r"Errors\s+(\d+)\s+Warnings\s+(\d+)", text, re.IGNORECASE)
    if m_summary:
        return {
            "erc_errors": int(m_summary.group(1)),
            "erc_warnings": int(m_summary.group(2)),
        }

    block_matches = re.findall(
        r"^\[([a-zA-Z0-9_]+)\]:[^\n]*\n\s*;\s*(error|warning|exclusion)\b",
        text,
        flags=re.MULTILINE | re.IGNORECASE,
    )
    erc_errors = sum(1 for _, sev in block_matches if sev.lower() == "error")
    erc_warnings = sum(1 for _, sev in block_matches if sev.lower() == "warning")
    return {"erc_errors": erc_errors, "erc_warnings": erc_warnings}


def parse_kibot_outputs(
    out_dir: Path,
    *,
    expect_drc: bool,
    expect_erc: bool,
) -> tuple[dict[str, Any], list[Path]]:
    """Discover and parse real KiBot/KiCad DRC and ERC reports from out_dir.

    Raises AdapterError if an expected report is missing so missing outputs are
    never silently treated as zero-error passes.
    """
    if not out_dir.is_dir():
        raise AdapterError(f"KiBot output directory was not created: {out_dir}")

    merged: dict[str, Any] = {}
    diagnostics: list[dict[str, Any]] = []
    discovered: list[Path] = []
    parsed_drc = False
    parsed_erc = False

    drc_json_files = sorted(out_dir.glob("*-drc.json"))
    drc_txt_files = sorted(out_dir.glob("*-drc.txt"))
    erc_json_files = sorted(out_dir.glob("*-erc.json"))
    erc_txt_files = sorted(out_dir.glob("*-erc.txt"))
    summary_path = out_dir / "kibot-summary.json"

    if drc_json_files:
        drc_path = drc_json_files[0]
        drc_payload = json.loads(drc_path.read_text(encoding="utf-8"))
        merged.update(parse_kicad_drc_json(drc_payload))
        diagnostics.extend(extract_kicad_drc_diagnostics(drc_payload))
        discovered.append(drc_path)
        parsed_drc = True
    elif drc_txt_files:
        drc_path = drc_txt_files[0]
        merged.update(
            parse_kicad_drc_text(drc_path.read_text(encoding="utf-8", errors="replace"))
        )
        discovered.append(drc_path)
        parsed_drc = True

    if erc_json_files:
        erc_path = erc_json_files[0]
        erc_payload = json.loads(erc_path.read_text(encoding="utf-8"))
        merged.update(parse_kicad_erc_json(erc_payload))
        diagnostics.extend(extract_kicad_erc_diagnostics(erc_payload))
        discovered.append(erc_path)
        parsed_erc = True
    elif erc_txt_files:
        erc_path = erc_txt_files[0]
        merged.update(
            parse_kicad_erc_text(erc_path.read_text(encoding="utf-8", errors="replace"))
        )
        discovered.append(erc_path)
        parsed_erc = True

    if summary_path.is_file():
        summary_data = json.loads(summary_path.read_text(encoding="utf-8"))
        if isinstance(summary_data, dict):
            if "drc_errors" in summary_data and not parsed_drc:
                parsed_drc = True
            if "erc_errors" in summary_data and not parsed_erc:
                parsed_erc = True
            for key, value in summary_data.items():
                if key not in merged:
                    merged[key] = value
            discovered.append(summary_path)

    if expect_drc and not parsed_drc:
        raise AdapterError(
            "KiBot completed without writing expected DRC report (*-drc.json or *-drc.txt)."
        )
    if expect_erc and not parsed_erc:
        raise AdapterError(
            "KiBot completed without writing expected ERC report (*-erc.json or *-erc.txt)."
        )
    if diagnostics:
        merged["diagnostics"] = diagnostics
    return merged, discovered


def evaluate_kibot_report(
    raw: dict[str, Any],
    *,
    workshop: WorkshopProfile | None,
) -> tuple[dict[str, Quantity], list[dict[str, Any]]]:
    """Evaluate parsed KiBot/KiCad DFM violations and bench reflow clearance."""
    erc_errors = int(raw.get("erc_errors", 0))
    drc_errors = int(raw.get("drc_errors", 0))
    trace_space_violations = int(raw.get("trace_space_violations", 0))
    annular_ring_violations = int(raw.get("annular_ring_violations", 0))
    solder_mask_slivers = int(raw.get("solder_mask_slivers", 0))
    courtyard_collisions = int(raw.get("courtyard_collisions", 0))
    board_x = float(raw.get("board_width_mm", 0.0))
    board_y = float(raw.get("board_height_mm", 0.0))

    findings: list[dict[str, Any]] = []
    for fid, cat, count, label in (
        ("kibot:erc", "erc", erc_errors, "ERC errors"),
        ("kibot:drc", "drc", drc_errors, "DRC errors"),
        (
            "kibot:trace_space",
            "trace_space",
            trace_space_violations,
            "Trace/space fab violations",
        ),
        (
            "kibot:annular_ring",
            "annular_ring",
            annular_ring_violations,
            "Annular ring violations",
        ),
        (
            "kibot:solder_mask_sliver",
            "solder_mask_sliver",
            solder_mask_slivers,
            "Solder mask sliver violations",
        ),
        (
            "kibot:courtyard",
            "courtyard_collision",
            courtyard_collisions,
            "Courtyard / 3D body collisions",
        ),
    ):
        findings.append(
            {
                "id": fid,
                "category": cat,
                "severity": "pass" if count == 0 else "fail",
                "feature_id": cat,
                "margin": {"value": -count, "unit": "count"},
                "message": f"{label}: {count}.",
            }
        )

    reflow_margin_mm: float | None = None
    if (
        workshop is not None
        and workshop.electronics is not None
        and workshop.electronics.reflow_hotplate_area is not None
        and board_x > 0
        and board_y > 0
    ):
        hx = float(
            as_quantity(workshop.electronics.reflow_hotplate_area.x).to("mm").magnitude
        )
        hy = float(
            as_quantity(workshop.electronics.reflow_hotplate_area.y).to("mm").magnitude
        )
        fit_normal = min(hx - board_x, hy - board_y)
        fit_rot = min(hx - board_y, hy - board_x)
        reflow_margin_mm = max(fit_normal, fit_rot)
        findings.append(
            {
                "id": "kibot:reflow_hotplate",
                "category": "reflow_clearance",
                "severity": "pass" if reflow_margin_mm >= 0 else "warn",
                "feature_id": "reflow_hotplate_area",
                "margin": {"value": round(reflow_margin_mm, 3), "unit": "mm"},
                "message": f"Board {board_x:.1f}x{board_y:.1f} mm vs bench hotplate {hx:.1f}x{hy:.1f} mm (margin {reflow_margin_mm:.1f} mm).",
            }
        )

    metrics: dict[str, Quantity] = {
        "erc_errors": Quantity(value=erc_errors, unit="count"),
        "drc_errors": Quantity(value=drc_errors, unit="count"),
        "trace_space_violations": Quantity(value=trace_space_violations, unit="count"),
        "annular_ring_violations": Quantity(
            value=annular_ring_violations, unit="count"
        ),
        "solder_mask_slivers": Quantity(value=solder_mask_slivers, unit="count"),
        "courtyard_collisions": Quantity(value=courtyard_collisions, unit="count"),
        "fail_findings": Quantity(
            value=sum(1 for f in findings if f["severity"] == "fail"), unit="count"
        ),
        "warn_findings": Quantity(
            value=sum(1 for f in findings if f["severity"] == "warn"), unit="count"
        ),
    }
    if "drc_warnings" in raw:
        metrics["drc_warnings"] = Quantity(value=int(raw["drc_warnings"]), unit="count")
    if "erc_warnings" in raw:
        metrics["erc_warnings"] = Quantity(value=int(raw["erc_warnings"]), unit="count")
    if "unconnected_pads" in raw:
        metrics["unconnected_pads"] = Quantity(
            value=int(raw["unconnected_pads"]), unit="count"
        )
    if reflow_margin_mm is not None:
        metrics["reflow_hotplate_margin"] = Quantity(
            value=round(reflow_margin_mm, 3), unit="mm"
        )
    return metrics, findings


def _stage_kicad_companions(
    source_path: Path,
    staged_files: dict[str, str | bytes],
    *,
    include_sibling_schematics: bool = False,
) -> None:
    """Stage KiCad project companions (.kicad_pro, .kicad_dru, libs, sub-sheets, 3D models)."""
    stage_kicad_project_companions(
        source_path,
        source_path.parent,
        staged_files,
        inputs=None,
        include_sibling_schematics=include_sibling_schematics,
    )


class PcbDfmAdapter:
    """Headless KiBot PCB DFM & fab-pack verification adapter."""

    name = "pcb_dfm"
    implementation_name = "kibot"
    version = "0.1.0"
    domain = "electronics"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(KIBOT_SPEC, backend=validate_backend(backend))
        return replace(availability, adapter=self.name)

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        timeout_seconds = float(
            config.get("timeout_seconds", KIBOT_SPEC.timeout_seconds)
        )
        max_diagnostics = max(
            0, int(config.get("max_diagnostics", DEFAULT_MAX_DIAGNOSTICS))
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

        sch_raw = config.get("schematic")
        pcb_raw = config.get("pcb")
        if not sch_raw and not pcb_raw:
            raise AdapterError("kibot requires at least one of schematic or pcb path")

        staged_files: dict[str, str | bytes] = {}
        inputs = []
        sch_name = None
        pcb_name = None
        if sch_raw:
            sch_path = safe_project_path(context.project_dir, str(sch_raw))
            if not sch_path.is_file():
                raise AdapterError(f"KiBot schematic not found: {sch_raw}")
            sch_name = sch_path.name
            staged_files[sch_name] = sch_path.read_bytes()
            inputs.append(
                make_artifact(
                    sch_path, context.project_dir, "kicad-schematic", "text/plain"
                )
            )
            _stage_kicad_companions(
                sch_path, staged_files, include_sibling_schematics=True
            )
        if pcb_raw:
            pcb_path = safe_project_path(context.project_dir, str(pcb_raw))
            if not pcb_path.is_file():
                raise AdapterError(f"KiBot PCB not found: {pcb_raw}")
            pcb_name = pcb_path.name
            staged_files[pcb_name] = pcb_path.read_bytes()
            inputs.append(
                make_artifact(pcb_path, context.project_dir, "kicad-pcb", "text/plain")
            )
            _stage_kicad_companions(pcb_path, staged_files)

        for extra_raw in config.get("extra_files", []):
            extra_path = safe_project_path(context.project_dir, str(extra_raw))
            if not extra_path.is_file():
                raise AdapterError(f"KiBot extra dependency not found: {extra_raw}")
            staged_files[extra_path.name] = extra_path.read_bytes()

        kibot_yaml = generate_kibot_yaml(
            run_erc=bool(sch_name),
            run_drc=bool(pcb_name),
            min_trace_mm=float(
                as_quantity(
                    config.get("min_trace_width", {"value": 0.127, "unit": "mm"})
                )
                .to("mm")
                .magnitude
            ),
            min_clearance_mm=float(
                as_quantity(config.get("min_clearance", {"value": 0.127, "unit": "mm"}))
                .to("mm")
                .magnitude
            ),
            min_annular_ring_mm=float(
                as_quantity(
                    config.get("min_annular_ring", {"value": 0.13, "unit": "mm"})
                )
                .to("mm")
                .magnitude
            ),
            min_solder_mask_sliver_mm=float(
                as_quantity(
                    config.get("min_solder_mask_sliver", {"value": 0.1, "unit": "mm"})
                )
                .to("mm")
                .magnitude
            ),
        )
        staged_files["dfm.kibot.yaml"] = kibot_yaml
        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, staged_files)
        inputs.append(
            make_artifact(
                stage_dir / "dfm.kibot.yaml",
                context.project_dir,
                "kibot-config",
                "application/yaml",
            )
        )

        args = ["-c", "dfm.kibot.yaml", "-d", "out"]
        if sch_name:
            args.extend(["-e", sch_name])
        if pcb_name:
            args.extend(["-b", pcb_name])

        outcome = self.runtime.execute(
            KIBOT_SPEC,
            args,
            run_dir=context.run_dir,
            work_dir=stage_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            docker_command=["kibot", *args],
            input_hash=input_hash,
        )
        if not outcome.available:
            return build_unavailable_result(
                self.name, outcome, context.run_dir, context.project_dir, inputs
            )
        if outcome.returncode not in (0, *KIBOT_VIOLATION_EXIT_CODES):
            raise AdapterError(format_execution_error(self.name, outcome))

        out_dir = stage_dir / "out"
        raw_data, raw_report_paths = parse_kibot_outputs(
            out_dir,
            expect_drc=bool(pcb_name),
            expect_erc=bool(sch_name),
        )
        raw_diagnostics = (
            raw_data.pop("diagnostics")
            if isinstance(raw_data.get("diagnostics"), list)
            else []
        )
        diag_summary = summarize_kicad_diagnostics(
            raw_diagnostics, max_items=max_diagnostics
        )
        metrics, findings = evaluate_kibot_report(raw_data, workshop=workshop)

        prov = provenance_metadata(
            outcome, "unverified", {"kibot_returncode": outcome.returncode}
        )
        report_path = context.run_dir / "kibot-report.json"
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    "raw": raw_data,
                    "findings": findings,
                    **diag_summary,
                    "provenance": prov,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        report_art = make_artifact(
            report_path, context.project_dir, "kibot-report", "application/json"
        )
        artifacts = [report_art]
        for raw_path in raw_report_paths:
            media = (
                "application/json"
                if raw_path.suffix.lower() == ".json"
                else "text/plain"
            )
            artifacts.append(
                make_artifact(raw_path, context.project_dir, "kibot-raw", media)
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
                **provenance_metadata(
                    outcome,
                    verification_status,
                    {
                        "kibot_returncode": outcome.returncode,
                        **diag_summary,
                    },
                ),
            },
            command=outcome.command,
        )
