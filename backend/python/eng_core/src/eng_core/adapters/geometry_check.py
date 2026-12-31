"""Pluggable subprocess geometry check adapter."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from ..geometry import BuiltNode, Geometry, json_value
from ..models import Artifact, Quantity, RequirementResult, Transform
from ..spine import requirement_rows, sha256_file
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionOutcome,
    adapter_config,
    format_execution_error,
    native_only_availability,
    read_json_report,
)


class GeometryCheckAdapter:
    name = "geometry_check"
    version = "0.1.0"
    domain = "geometry"
    requires_build = True

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        return native_only_availability(
            adapter=self.name,
            domain=self.domain,
            binary_or_package="eng_core",
            version=self.version,
            install_hint="Built into eng-core.",
            backend=backend,
        )

    def _artifact(self, path: Path, project_dir: Path, role: str) -> Artifact:
        return Artifact(
            path=path.resolve().relative_to(project_dir).as_posix(),
            sha256=sha256_file(path),
            media_type="application/json",
            role=role,
        )

    def _node_paths(
        self, built: BuiltNode, directory: Path
    ) -> tuple[dict[str, str], dict[str, str]]:
        paths: dict[str, str] = {}
        leaf_paths: dict[str, str] = {}

        def apply_ancestors(
            geometry: Geometry, transforms: list[Transform]
        ) -> Geometry:
            transformed = geometry
            for transform in reversed(transforms):
                transformed = transformed.transformed(
                    transform, unit=transformed.length_unit
                )
            return transformed

        def visit(node: BuiltNode, ancestors: list[Transform]) -> None:
            geometry = node.world_geometry()
            if geometry is not None:
                path = directory / (node.node.id + ".mesh.json")
                geometry.write(path)
                paths[node.node.id] = str(path)
            if node.geometry is not None:
                leaf_world = apply_ancestors(node.geometry, ancestors)
                leaf_path = directory / (node.node.id + ".world-leaf.mesh.json")
                leaf_world.write(leaf_path)
                leaf_paths[node.node.id] = str(leaf_path)
            for child in node.children:
                visit(child, [*ancestors, child.node.transform])

        visit(built, [])
        return paths, leaf_paths

    def run(self, context: AdapterContext) -> AdapterResult:
        if context.build is None:
            raise AdapterError("geometry_check requires a completed build")
        config = adapter_config(context.spine, self.name, context.parameters)
        geometry_dir = context.run_dir / "geometry"
        node_paths, leaf_paths = self._node_paths(context.build, geometry_dir)
        if not node_paths:
            raise AdapterError("geometry_check requires tessellated geometry")
        report_path = context.run_dir / "geometry-check.json"
        request_path = context.run_dir / "geometry-check-request.json"
        request: dict[str, object] = {
            "mesh_path": node_paths[context.spine.root.id],
            "root_node": context.spine.root.id,
            "node_geometries": node_paths,
            "leaf_geometries": leaf_paths,
            "report_path": str(report_path),
            "requirements": [
                row
                for row in requirement_rows(context.spine)
                if row.get("adapter") in (None, "geometry_check")
            ],
            "run_id": context.run_dir.name,
        }
        for optional_key in (
            "check_interference",
            "kinematic_sweeps",
            "rf_keepout_zones",
            "max_effective_wall_thickness",
            "hollowness_nodes",
        ):
            if optional_key in config:
                request[optional_key] = config[optional_key]

        linked_pcb_step: Path | None = None
        if config.get("pcb_step"):
            from .runtime import safe_project_path

            cand = safe_project_path(context.project_dir, str(config["pcb_step"]))
            if cand.is_file():
                linked_pcb_step = cand
        elif config.get("include_latest_pcb"):
            runs_dir = context.project_dir / "runs"
            if runs_dir.is_dir():
                for run_json in sorted(runs_dir.glob("*/run.json"), reverse=True):
                    try:
                        rdata = json.loads(run_json.read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError):
                        continue
                    if rdata.get("adapter") != "pcb_design":
                        continue
                    for out_art in rdata.get("outputs", []):
                        if isinstance(out_art, dict) and out_art.get("role") == "kicad-step":
                            cand = context.project_dir / str(out_art.get("path", ""))
                            if cand.is_file():
                                linked_pcb_step = cand
                                break
                    if linked_pcb_step is not None:
                        break
        if linked_pcb_step is not None:
            request["pcb_step"] = linked_pcb_step.resolve().relative_to(
                context.project_dir.resolve()
            ).as_posix()
        request_path.write_text(
            json.dumps(json_value(request), indent=2) + "\n", encoding="utf-8"
        )
        worker = Path(__file__).with_name("geometry_check_worker.py").resolve()
        command = [sys.executable, str(worker), "--request", str(request_path)]
        environment = os.environ.copy()
        source_root = str(Path(__file__).resolve().parents[2])
        environment["PYTHONPATH"] = source_root + (
            os.pathsep + environment["PYTHONPATH"]
            if environment.get("PYTHONPATH")
            else ""
        )
        sc_assembly = (
            context.project_dir
            / "artifacts"
            / "latest"
            / f"{context.spine.root.id}.sc"
        )
        if config.get("interference_engine") == "solidcraft" and sc_assembly.is_file():
            return self._run_solidcraft_fast_check(context, sc_assembly, report_path)

        try:
            completed = subprocess.run(
                command,
                cwd=context.project_dir,
                env=environment,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=int(config.get("timeout_seconds", 120)),
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            if sc_assembly.is_file():
                return self._run_solidcraft_fast_check(context, sc_assembly, report_path)
            raise AdapterError("geometry_check exceeded timeout") from exc
        except OSError as exc:
            raise AdapterError(f"geometry_check failed to launch: {exc}") from exc
        outcome = ExecutionOutcome(
            available=True,
            succeeded=completed.returncode == 0,
            backend="native",
            command=command,
            returncode=completed.returncode,
            stdout=completed.stdout or "",
            stderr=completed.stderr or "",
        )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))
        report = read_json_report(report_path, self.name, outcome)
        metrics = {
            key: Quantity.model_validate(value)
            for key, value in report["metrics"].items()
        }
        results = [
            RequirementResult.model_validate(value)
            for value in report["requirement_results"]
        ]
        artifact = self._artifact(report_path, context.project_dir, "solver-report")
        for result in results:
            result.evidence = [artifact.path]
        inputs = [
            self._artifact(Path(path), context.project_dir, "solver-input")
            for path in node_paths.values()
        ]
        inputs.append(
            self._artifact(request_path, context.project_dir, "solver-request")
        )
        if linked_pcb_step is not None:
            inputs.append(
                Artifact(
                    path=linked_pcb_step.resolve()
                    .relative_to(context.project_dir.resolve())
                    .as_posix(),
                    sha256=sha256_file(linked_pcb_step),
                    media_type="application/step",
                    role="kicad-step",
                )
            )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=[artifact],
            inputs=inputs,
            metadata={
                "verification_status": report["verification_status"],
                "mesh_path": str(
                    Path(node_paths[context.spine.root.id]).relative_to(
                        context.project_dir
                    )
                ),
                "node_metrics": report.get("node_metrics", {}),
                "interference_pairs": report.get("interference_pairs", []),
                "kinematic_sweep_interferences": report.get(
                    "kinematic_sweep_interferences", []
                ),
                "rf_keepout_violations": report.get("rf_keepout_violations", []),
                "hollowness_audit": report.get("hollowness_audit", []),
            },
            command=command,
        )

    def _run_solidcraft_fast_check(
        self,
        context: AdapterContext,
        sc_assembly: Path,
        report_path: Path,
    ) -> AdapterResult:
        """Fast SolidCraft native Rust B-rep interference check separating cross-part vs internal vendor overlaps."""
        from .runtime import evaluate_adapter_requirements
        from .solidcraft_runner import SolidCraftMcpSession

        async def _probe() -> dict[str, Any]:
            async with SolidCraftMcpSession(
                [context.project_dir], timeout=90.0, cwd=context.project_dir, probe_contracts=False
            ) as design:
                await design._object_tool("open", {"path": str(sc_assembly)})
                inter = await design.call_command("inspect.interference", {})
                meas = await design.measure_async(summary=True)
                return {"interference": inter, "measure": meas}

        raw = asyncio.run(_probe())
        inter = raw["interference"]
        meas = raw["measure"]
        cross_pairs: list[dict[str, Any]] = []
        internal_overlaps: list[dict[str, Any]] = []
        for item in inter.get("interferences") or []:
            pa = (item.get("a_part") or {}).get("path") or [item.get("a")]
            pb = (item.get("b_part") or {}).get("path") or [item.get("b")]
            root_a = str(pa[0]) if pa else str(item.get("a"))
            root_b = str(pb[0]) if pb else str(item.get("b"))
            entry = {
                "a": root_a,
                "b": root_b,
                "volume_mm3": round(float(item.get("volume_mm3", 0.0)), 6),
            }
            if root_a == root_b:
                internal_overlaps.append(entry)
            else:
                cross_pairs.append(entry)

        total = meas.get("total") or {}
        metrics: dict[str, Quantity] = {
            "interference_pair_count": Quantity(value=float(len(cross_pairs)), unit="count"),
            "internal_vendor_overlap_count": Quantity(
                value=float(len(internal_overlaps)), unit="count"
            ),
            "checked_pair_count": Quantity(
                value=float(inter.get("checked", 0)), unit="count"
            ),
            "body_count": Quantity(
                value=float(len(meas.get("bodies") or [])), unit="count"
            ),
            "volume": Quantity(
                value=float(total.get("volume_mm3", 0.0)), unit="mm**3"
            ),
        }

        report_payload = {
            "adapter": self.name,
            "engine": "solidcraft_native",
            "metrics": {k: v.model_dump(mode="json") for k, v in metrics.items()},
            "interference_pairs": cross_pairs,
            "internal_vendor_overlaps": internal_overlaps,
        }
        report_path.write_text(
            json.dumps(report_payload, indent=2) + "\n", encoding="utf-8"
        )
        artifact = self._artifact(report_path, context.project_dir, "solver-report")
        results, verification_status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [artifact.path]
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=[artifact],
            inputs=[],
            metadata={
                "engine": "solidcraft_native",
                "verification_status": verification_status,
                "interference_pairs": cross_pairs,
                "internal_vendor_overlaps": internal_overlaps,
            },
            command=["solidcraft-cli", "mcp", "inspect.interference"],
        )
