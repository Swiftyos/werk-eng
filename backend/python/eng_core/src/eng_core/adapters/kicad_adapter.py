"""KiCad (kicad-cli) adapter for ERC, DRC, Gerber/drill/BOM/pos fab packs, and STEP/SVG export."""

from __future__ import annotations

import csv
import json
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

        def stage_library_tables(source_path: Path) -> None:
            # KiCad resolves project-local library tables from the staged project
            # directory. Keep ERC/BOM reproducible instead of silently dropping them.
            for table_name in ("sym-lib-table", "fp-lib-table"):
                table_path = source_path.parent / table_name
                if table_path.is_file() and table_name not in staged:
                    staged[table_name] = table_path.read_bytes()
                    inputs.append(
                        make_artifact(
                            table_path,
                            context.project_dir,
                            "kicad-library-table",
                            "text/plain",
                        )
                    )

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
            # Also stage companion .kicad_pro if present
            pro_path = sch_path.with_suffix(".kicad_pro")
            if pro_path.is_file():
                staged[pro_path.name] = pro_path.read_bytes()
            stage_library_tables(sch_path)

        if raw_pcb:
            pcb_path = safe_project_path(context.project_dir, str(raw_pcb))
            if not pcb_path.is_file():
                raise AdapterError(f"KiCad PCB not found: {raw_pcb}")
            pcb_name = pcb_path.name
            staged[pcb_name] = pcb_path.read_bytes()
            inputs.append(
                make_artifact(pcb_path, context.project_dir, "kicad-pcb", "text/plain")
            )
            pro_path = pcb_path.with_suffix(".kicad_pro")
            if pro_path.is_file() and pro_path.name not in staged:
                staged[pro_path.name] = pro_path.read_bytes()
            stage_library_tables(pcb_path)

        default_tasks: list[str] = []
        if sch_name:
            default_tasks.extend(["erc", "bom"])
        if pcb_name:
            default_tasks.extend(["drc", "gerbers", "drill", "pos", "svg"])
        tasks = [str(t).lower() for t in config.get("tasks", default_tasks)]
        allowed_tasks = {"erc", "drc", "gerbers", "drill", "bom", "pos", "step", "svg"}
        unknown = [t for t in tasks if t not in allowed_tasks]
        if unknown:
            raise AdapterError(
                f"Unsupported KiCad task(s): {unknown}; allowed: {sorted(allowed_tasks)}"
            )
        sch_required = [t for t in tasks if t in {"erc", "bom"}]
        if sch_required and not sch_name:
            raise AdapterError(
                f"KiCad task(s) {sch_required} require a schematic file ('schematic')."
            )
        pcb_required = [
            t for t in tasks if t in {"drc", "gerbers", "drill", "pos", "step", "svg"}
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
                {"tasks": tasks, "commands_count": len(commands_run)},
            ),
            command=commands_run[0] if commands_run else [],
        )
