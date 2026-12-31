"""KiCad (kicad-cli) adapter for ERC, DRC, Gerber/drill/BOM/pos fab packs, and STEP/SVG export."""

from __future__ import annotations

import csv
import json
import re
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..models import Artifact, Quantity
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

KICAD_SPEC = ExecutionSpec(
    adapter="kicad",
    domain="electronics",
    native_binaries=("kicad-cli",),
    docker_image=None,
    version_args=("--version",),
    install_hint="Install KiCad from an official platform package so kicad-cli is on PATH. The former latest Docker tag is absent; no unverified substitute is configured.",
    timeout_seconds=180.0,
)

DEFAULT_MAX_DIAGNOSTICS = 50
MAX_COMPANION_BYTES = 20 * 1024 * 1024
_NET_BRACKET_RE = re.compile(r"\[([^\[\]]+)\]")
_LAYER_RE = re.compile(r"\bon\s+([A-Za-z0-9_.]+)")
_SEVERITY_RANK = {"error": 0, "warning": 1, "info": 2}


def _normalize_diagnostic_item(raw_item: Any) -> dict[str, Any] | None:
    if not isinstance(raw_item, dict):
        return None
    desc = str(raw_item.get("description", "")).strip()
    out: dict[str, Any] = {}
    if desc:
        out["description"] = desc
    pos = raw_item.get("pos")
    if isinstance(pos, dict) and "x" in pos and "y" in pos:
        try:
            out["pos_mm"] = {
                "x": round(float(pos["x"]), 4),
                "y": round(float(pos["y"]), 4),
            }
        except (TypeError, ValueError):
            pass
    net = raw_item.get("net")
    if isinstance(net, str) and net.strip():
        out["net"] = net.strip()
    elif desc:
        m_net = _NET_BRACKET_RE.search(desc)
        if m_net:
            out["net"] = m_net.group(1).strip()
    layer = raw_item.get("layer")
    if isinstance(layer, str) and layer.strip():
        out["layer"] = layer.strip()
    elif desc:
        m_layer = _LAYER_RE.search(desc)
        if m_layer:
            out["layer"] = m_layer.group(1).strip()
    return out or None


def _normalize_violation(
    raw: Any,
    *,
    source: str,
    sheet: str | None = None,
) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    if raw.get("excluded") is True:
        return None
    severity = str(raw.get("severity", "error")).strip().lower() or "error"
    if severity == "exclusion":
        return None
    vtype = str(raw.get("type", source)).strip() or source
    desc = str(raw.get("description", "")).strip()
    items: list[dict[str, Any]] = []
    raw_items = raw.get("items")
    if isinstance(raw_items, list):
        for entry in raw_items:
            norm = _normalize_diagnostic_item(entry)
            if norm is not None:
                items.append(norm)
    entry_out: dict[str, Any] = {
        "source": source,
        "type": vtype,
        "severity": severity,
        "description": desc,
    }
    if sheet:
        entry_out["sheet"] = sheet
    if items:
        entry_out["items"] = items
    return entry_out


def extract_kicad_erc_diagnostics(erc_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Extract structured, locatable ERC diagnostics from KiCad JSON output."""
    diagnostics: list[dict[str, Any]] = []
    for sheet in erc_data.get("sheets", []):
        if not isinstance(sheet, dict):
            continue
        sheet_path = str(sheet.get("path") or sheet.get("uuid_path") or "").strip() or None
        for item in sheet.get("violations", []):
            norm = _normalize_violation(item, source="erc", sheet=sheet_path)
            if norm is not None:
                diagnostics.append(norm)
    for item in erc_data.get("violations", []):
        norm = _normalize_violation(item, source="erc")
        if norm is not None:
            diagnostics.append(norm)
    return diagnostics


def extract_kicad_drc_diagnostics(drc_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Extract structured, locatable DRC, unconnected, and parity diagnostics."""
    diagnostics: list[dict[str, Any]] = []
    for item in drc_data.get("violations", []):
        norm = _normalize_violation(item, source="drc")
        if norm is not None:
            diagnostics.append(norm)
    for item in drc_data.get("unconnected_items", []):
        norm = _normalize_violation(item, source="unconnected")
        if norm is not None:
            diagnostics.append(norm)
    for item in drc_data.get("schematic_parity", []):
        norm = _normalize_violation(item, source="schematic_parity")
        if norm is not None:
            diagnostics.append(norm)
    return diagnostics


def summarize_kicad_diagnostics(
    diagnostics: list[dict[str, Any]],
    *,
    max_items: int = DEFAULT_MAX_DIAGNOSTICS,
) -> dict[str, Any]:
    """Sort errors first, group counts by rule type, and cap inline diagnostics."""
    ordered = sorted(
        diagnostics,
        key=lambda d: (
            _SEVERITY_RANK.get(str(d.get("severity", "")).lower(), 9),
            str(d.get("source", "")),
            str(d.get("type", "")),
        ),
    )
    by_type: dict[str, int] = {}
    for entry in ordered:
        key = str(entry.get("type") or entry.get("source") or "unknown")
        by_type[key] = by_type.get(key, 0) + 1
    cap = max(0, int(max_items))
    capped = ordered[:cap]
    return {
        "diagnostics": capped,
        "diagnostics_total": len(ordered),
        "diagnostics_truncated": len(ordered) > len(capped),
        "diagnostics_by_type": by_type,
    }


def parse_kicad_erc(erc_data: dict[str, Any]) -> dict[str, int]:
    """Parse KiCad sch erc --format json output."""
    violations = 0
    errors = 0
    warnings = 0
    for sheet in erc_data.get("sheets", []):
        for item in sheet.get("violations", []):
            violations += 1
            sev = str(item.get("severity", "")).lower()
            if sev == "error":
                errors += 1
            elif sev == "warning":
                warnings += 1
    for item in erc_data.get("violations", []):
        violations += 1
        sev = str(item.get("severity", "")).lower()
        if sev == "error":
            errors += 1
        elif sev == "warning":
            warnings += 1
    return {
        "erc_violations": violations,
        "erc_errors": errors,
        "erc_warnings": warnings,
    }


def stage_kicad_project_companions(
    source_path: Path,
    project_dir: Path,
    staged: dict[str, str | bytes],
    inputs: list[Artifact] | None = None,
    *,
    include_sibling_schematics: bool = True,
) -> None:
    """Stage KiCad project companions: .kicad_pro/.kicad_dru/.kicad_prl, lib tables,
    hierarchical sub-sheets, local .kicad_sym, .pretty footprints, and .3dshapes models.
    """
    parent = source_path.parent
    stem = source_path.stem
    total_bytes = sum(
        len(v) if isinstance(v, (bytes, bytearray)) else len(v.encode("utf-8"))
        for v in staged.values()
    )

    def _add_file(candidate: Path, role: str, media: str = "text/plain") -> None:
        nonlocal total_bytes
        if candidate.is_symlink() or not candidate.is_file():
            return
        try:
            rel_key = candidate.relative_to(parent).as_posix()
        except ValueError:
            return
        if rel_key in staged:
            return
        size = candidate.stat().st_size
        if total_bytes + size > MAX_COMPANION_BYTES:
            return
        data = candidate.read_bytes()
        staged[rel_key] = data
        total_bytes += len(data)
        if inputs is not None:
            inputs.append(make_artifact(candidate, project_dir, role, media))

    for suffix, role in (
        (".kicad_pro", "kicad-project"),
        (".kicad_dru", "kicad-rules"),
        (".kicad_prl", "kicad-project-local"),
    ):
        _add_file(parent / f"{stem}{suffix}", role)
    for dru in sorted(parent.glob("*.kicad_dru")):
        _add_file(dru, "kicad-rules")
    for table_name in ("sym-lib-table", "fp-lib-table"):
        _add_file(parent / table_name, "kicad-library-table")
    if include_sibling_schematics:
        for sibling in sorted(parent.rglob("*.kicad_sch")):
            _add_file(sibling, "kicad-schematic")
    for sym_lib in sorted(parent.rglob("*.kicad_sym")):
        _add_file(sym_lib, "kicad-symbol-library")
    for pretty_dir in sorted(parent.rglob("*.pretty")):
        if pretty_dir.is_symlink() or not pretty_dir.is_dir():
            continue
        for mod_file in sorted(pretty_dir.glob("*.kicad_mod")):
            _add_file(mod_file, "kicad-footprint")
    for shapes_dir in sorted(parent.rglob("*.3dshapes")):
        if shapes_dir.is_symlink() or not shapes_dir.is_dir():
            continue
        for model_file in sorted(shapes_dir.rglob("*")):
            if model_file.suffix.lower() in {".step", ".stp", ".wrl", ".glb", ".gltf"}:
                _add_file(model_file, "kicad-3d-model", "application/octet-stream")


def parse_kicad_drc(drc_data: dict[str, Any]) -> dict[str, int]:
    """Parse KiCad pcb drc --format json output."""
    violations = 0
    errors = 0
    warnings = 0
    for item in drc_data.get("violations", []):
        violations += 1
        sev = str(item.get("severity", "")).lower()
        if sev == "error":
            errors += 1
        elif sev == "warning":
            warnings += 1
    unconnected = len(drc_data.get("unconnected_items", []))
    return {
        "drc_violations": violations,
        "drc_errors": errors,
        "drc_warnings": warnings,
        "unconnected_items": unconnected,
    }


class PcbDesignAdapter:
    name = "pcb_design"
    implementation_name = "kicad"
    version = "0.1.0"
    domain = "electronics"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(KICAD_SPEC, backend=backend)  # type: ignore[arg-type]
        return replace(availability, adapter=self.name)

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        timeout_seconds = float(
            config.get("timeout_seconds", KICAD_SPEC.timeout_seconds)
        )
        max_diagnostics = max(
            0, int(config.get("max_diagnostics", DEFAULT_MAX_DIAGNOSTICS))
        )

        raw_sch = config.get("schematic")
        raw_pcb = config.get("pcb")
        if not raw_sch and not raw_pcb:
            raise AdapterError(
                "KiCad adapter requires 'schematic' (.kicad_sch) and/or 'pcb' (.kicad_pcb)"
            )

        staged: dict[str, str | bytes] = {}
        inputs: list[Artifact] = []
        sch_name: str | None = None
        pcb_name: str | None = None

        if raw_sch:
            sch_path = safe_project_path(context.project_dir, str(raw_sch))
            if not sch_path.is_file():
                raise AdapterError(f"KiCad schematic not found: {raw_sch}")
            sch_name = sch_path.name
            staged[sch_name] = sch_path.read_bytes()
            inputs.append(
                make_artifact(
                    sch_path, context.project_dir, "kicad-schematic", "text/plain"
                )
            )
            stage_kicad_project_companions(
                sch_path,
                context.project_dir,
                staged,
                inputs,
                include_sibling_schematics=True,
            )

        if raw_pcb:
            pcb_path = safe_project_path(context.project_dir, str(raw_pcb))
            if not pcb_path.is_file():
                raise AdapterError(f"KiCad PCB not found: {raw_pcb}")
            pcb_name = pcb_path.name
            staged[pcb_name] = pcb_path.read_bytes()
            inputs.append(
                make_artifact(pcb_path, context.project_dir, "kicad-pcb", "text/plain")
            )
            stage_kicad_project_companions(
                pcb_path,
                context.project_dir,
                staged,
                inputs,
                include_sibling_schematics=bool(raw_sch),
            )

        default_tasks: list[str] = []
        if sch_name:
            default_tasks.extend(["erc", "bom"])
        if pcb_name:
            default_tasks.extend(["drc", "gerbers", "drill", "pos", "svg"])
        tasks = [str(t).lower() for t in config.get("tasks", default_tasks)]
        allowed_tasks = {
            "erc",
            "drc",
            "gerbers",
            "drill",
            "bom",
            "pos",
            "step",
            "svg",
            "netlist",
            "render",
        }
        unknown = [t for t in tasks if t not in allowed_tasks]
        if unknown:
            raise AdapterError(
                f"Unsupported KiCad task(s): {unknown}; allowed: {sorted(allowed_tasks)}"
            )
        sch_required = [t for t in tasks if t in {"erc", "bom", "netlist"}]
        if sch_required and not sch_name:
            raise AdapterError(
                f"KiCad task(s) {sch_required} require a schematic file ('schematic')."
            )
        pcb_required = [
            t
            for t in tasks
            if t in {"drc", "gerbers", "drill", "pos", "step", "svg", "render"}
        ]
        if pcb_required and not pcb_name:
            raise AdapterError(
                f"KiCad task(s) {pcb_required} require a PCB file ('pcb')."
            )

        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, staged)

        availability = self.runtime.probe(KICAD_SPEC, backend=backend)
        if not availability.available:
            outcome = self.runtime.execute(
                KICAD_SPEC,
                ["--version"],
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
                {"tasks": tasks},
            )

        commands_run: list[list[str]] = []
        last_outcome: ExecutionOutcome | None = None
        artifacts: list[Artifact] = []
        metrics: dict[str, Quantity] = {}
        raw_diagnostics: list[dict[str, Any]] = []
        summary: dict[str, Any] = {"tasks": tasks, "results": {}}

        def run_kicad(args: list[str]) -> ExecutionOutcome:
            nonlocal last_outcome
            out = self.runtime.execute(
                KICAD_SPEC,
                args,
                run_dir=context.run_dir,
                work_dir=stage_dir,
                backend=backend,
                timeout_seconds=timeout_seconds,
                docker_command=["kicad-cli", *args],
                input_hash=input_hash,
            )
            last_outcome = out
            commands_run.append(out.command)
            if not out.succeeded:
                raise AdapterError(
                    f"kicad-cli {' '.join(args[:3])} failed: "
                    f"{format_execution_error(self.name, out)}"
                )
            return out

        for task in tasks:
            if task == "erc" and sch_name:
                run_kicad(
                    [
                        "sch",
                        "erc",
                        "--format",
                        "json",
                        "--severity-all",
                        "--output",
                        "erc.json",
                        sch_name,
                    ]
                )
                erc_file = stage_dir / "erc.json"
                erc_data = read_json_report(erc_file, self.name, last_outcome)
                erc_counts = parse_kicad_erc(erc_data)
                raw_diagnostics.extend(extract_kicad_erc_diagnostics(erc_data))
                summary["results"]["erc"] = erc_counts
                for k, v in erc_counts.items():
                    metrics[k] = Quantity(value=float(v), unit="count")
                artifacts.append(
                    make_artifact(
                        erc_file,
                        context.project_dir,
                        "kicad-erc",
                        "application/json",
                    )
                )
            elif task == "bom" and sch_name:
                run_kicad(["sch", "export", "bom", "--output", "bom.csv", sch_name])
                bom_file = stage_dir / "bom.csv"
                if bom_file.is_file():
                    rows = list(
                        csv.DictReader(
                            bom_file.read_text(
                                encoding="utf-8", errors="replace"
                            ).splitlines()
                        )
                    )
                    metrics["bom_component_count"] = Quantity(
                        value=float(len(rows)), unit="count"
                    )
                    summary["results"]["bom_rows"] = len(rows)
                    artifacts.append(
                        make_artifact(
                            bom_file, context.project_dir, "kicad-bom", "text/csv"
                        )
                    )
            elif task == "drc" and pcb_name:
                run_kicad(
                    [
                        "pcb",
                        "drc",
                        "--format",
                        "json",
                        "--severity-all",
                        "--output",
                        "drc.json",
                        pcb_name,
                    ]
                )
                drc_file = stage_dir / "drc.json"
                drc_data = read_json_report(drc_file, self.name, last_outcome)
                drc_counts = parse_kicad_drc(drc_data)
                raw_diagnostics.extend(extract_kicad_drc_diagnostics(drc_data))
                summary["results"]["drc"] = drc_counts
                for k, v in drc_counts.items():
                    metrics[k] = Quantity(value=float(v), unit="count")
                artifacts.append(
                    make_artifact(
                        drc_file,
                        context.project_dir,
                        "kicad-drc",
                        "application/json",
                    )
                )
            elif task == "gerbers" and pcb_name:
                gerber_dir = stage_dir / "gerbers"
                gerber_dir.mkdir(exist_ok=True)
                run_kicad(
                    ["pcb", "export", "gerbers", "--output", "gerbers/", pcb_name]
                )
                gfiles = sorted(p for p in gerber_dir.iterdir() if p.is_file())
                metrics["gerber_file_count"] = Quantity(
                    value=float(len(gfiles)), unit="count"
                )
                summary["results"]["gerber_files"] = [p.name for p in gfiles]
                for p in gfiles:
                    artifacts.append(
                        make_artifact(
                            p, context.project_dir, "kicad-gerber", "text/plain"
                        )
                    )
            elif task == "drill" and pcb_name:
                drill_dir = stage_dir / "drill"
                drill_dir.mkdir(exist_ok=True)
                run_kicad(["pcb", "export", "drill", "--output", "drill/", pcb_name])
                dfiles = sorted(p for p in drill_dir.iterdir() if p.is_file())
                metrics["drill_file_count"] = Quantity(
                    value=float(len(dfiles)), unit="count"
                )
                summary["results"]["drill_files"] = [p.name for p in dfiles]
                for p in dfiles:
                    artifacts.append(
                        make_artifact(
                            p, context.project_dir, "kicad-drill", "text/plain"
                        )
                    )
            elif task == "pos" and pcb_name:
                run_kicad(
                    [
                        "pcb",
                        "export",
                        "pos",
                        "--format",
                        "csv",
                        "--units",
                        "mm",
                        "--output",
                        "positions.csv",
                        pcb_name,
                    ]
                )
                pos_file = stage_dir / "positions.csv"
                if pos_file.is_file():
                    artifacts.append(
                        make_artifact(
                            pos_file, context.project_dir, "kicad-pos", "text/csv"
                        )
                    )
            elif task == "step" and pcb_name:
                run_kicad(["pcb", "export", "step", "--output", "board.step", pcb_name])
                step_file = stage_dir / "board.step"
                if step_file.is_file():
                    artifacts.append(
                        make_artifact(
                            step_file,
                            context.project_dir,
                            "kicad-step",
                            "application/step",
                        )
                    )
            elif task == "svg" and pcb_name:
                svg_layers = str(config.get("svg_layers", "F.Cu,B.Cu,Edge.Cuts"))
                run_kicad(
                    [
                        "pcb",
                        "export",
                        "svg",
                        "--layers",
                        svg_layers,
                        "--output",
                        "board.svg",
                        pcb_name,
                    ]
                )
                svg_file = stage_dir / "board.svg"
                if svg_file.is_file():
                    artifacts.append(
                        make_artifact(
                            svg_file, context.project_dir, "kicad-svg", "image/svg+xml"
                        )
                    )
            elif task == "netlist" and sch_name:
                run_kicad(
                    [
                        "sch",
                        "export",
                        "netlist",
                        "--format",
                        "spice",
                        "--output",
                        "circuit.cir",
                        sch_name,
                    ]
                )
                cir_file = stage_dir / "circuit.cir"
                if cir_file.is_file():
                    summary["results"]["spice_netlist"] = cir_file.name
                    artifacts.append(
                        make_artifact(
                            cir_file,
                            context.project_dir,
                            "kicad-spice-netlist",
                            "text/plain",
                        )
                    )
            elif task == "render" and pcb_name:
                render_views = (
                    ("top-assembly.svg", "F.Cu,F.SilkS,F.Fab,Edge.Cuts"),
                    ("bottom-assembly.svg", "B.Cu,B.SilkS,B.Fab,Edge.Cuts"),
                    ("copper-stack.svg", "F.Cu,B.Cu,Edge.Cuts"),
                )
                rendered_files: list[str] = []
                for filename, view_layers in render_views:
                    run_kicad(
                        [
                            "pcb",
                            "export",
                            "svg",
                            "--layers",
                            view_layers,
                            "--output",
                            filename,
                            pcb_name,
                        ]
                    )
                    out_svg = stage_dir / filename
                    if out_svg.is_file():
                        rendered_files.append(filename)
                        artifacts.append(
                            make_artifact(
                                out_svg,
                                context.project_dir,
                                "kicad-render-svg",
                                "image/svg+xml",
                            )
                        )
                summary["results"]["render_files"] = rendered_files

        diag_summary = summarize_kicad_diagnostics(
            raw_diagnostics, max_items=max_diagnostics
        )
        summary.update(diag_summary)

        report_path = context.run_dir / "kicad-report.json"
        report_path.write_text(
            json.dumps({"adapter": self.name, **summary}, indent=2) + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        all_artifacts = [report_artifact, *artifacts]

        assert last_outcome is not None
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_artifact.path]
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=all_artifacts,
            inputs=inputs,
            metadata=provenance_metadata(
                last_outcome,
                status,
                {
                    "tasks": tasks,
                    "commands_count": len(commands_run),
                    **diag_summary,
                },
            ),
            command=commands_run[0] if commands_run else [],
        )
