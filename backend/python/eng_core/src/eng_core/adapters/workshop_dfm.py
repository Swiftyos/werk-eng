"""Pluggable workshop DFM, part-splitting, BOM, and verification-plan adapter."""

from __future__ import annotations

import json
from pathlib import Path

from ..models import Artifact, Quantity, RequirementResult
from ..spine import requirement_rows, sha256_file
from ..verification import evaluate_requirement, summarize_status
from ..workshop import validate_workshop
from ..workshop_eval import evaluate_workshop
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import AdapterAvailability, native_only_availability


class WorkshopDfmAdapter:
    name = "workshop_dfm"
    version = "0.1.0"
    domain = "manufacturing"
    requires_build = False

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        return native_only_availability(
            adapter=self.name,
            domain=self.domain,
            binary_or_package="eng_core",
            version=self.version,
            install_hint="Built into eng-core.",
            backend=backend,
        )

    def _artifact(
        self,
        path: Path,
        project_dir: Path,
        role: str,
        media_type: str = "application/json",
    ) -> Artifact:
        return Artifact(
            path=path.resolve().relative_to(project_dir.resolve()).as_posix(),
            sha256=sha256_file(path),
            media_type=media_type,
            role=role,
        )

    def run(self, context: AdapterContext) -> AdapterResult:
        workshop = context.workshop
        workshop_sha256 = context.workshop_sha256
        workshop_path = context.workshop_path
        if workshop is None:
            raw_path = context.parameters.get("workshop_path")
            if not raw_path:
                raise AdapterError(
                    "workshop_dfm requires a workshop_path: supply parameters.workshop_path "
                    "or --workshop (e.g. examples/workshops/starter-lab.yaml)."
                )
            workshop_path = Path(str(raw_path)).expanduser().resolve()
            workshop, report = validate_workshop(workshop_path)
            if workshop is None or not report.valid:
                issue_lines = [
                    f"{issue.path}: {issue.message}" for issue in report.issues
                ]
                detail = (
                    "; ".join(issue_lines)
                    if issue_lines
                    else "invalid workshop profile"
                )
                raise AdapterError(f"Workshop validation failed: {detail}")
            workshop_sha256 = report.workshop_sha256

        evaluation = evaluate_workshop(
            context.spine,
            workshop,
            built=context.build,
            workshop_sha256=workshop_sha256,
        )
        report_path = context.run_dir / "workshop-dfm-report.json"
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(
            json.dumps(evaluation, indent=2) + "\n", encoding="utf-8"
        )

        report_artifact = self._artifact(
            report_path, context.project_dir, "workshop-dfm-report"
        )
        metrics = {
            key: Quantity.model_validate(value)
            for key, value in evaluation["metrics"].items()
        }

        dfm_reqs = [
            row
            for row in requirement_rows(context.spine)
            if row.get("adapter") == self.name
        ]
        results = [
            RequirementResult.model_validate(
                evaluate_requirement(row, evaluation["metrics"], [report_artifact.path])
            )
            for row in dfm_reqs
        ]
        verification_status = (
            summarize_status([r.model_dump(mode="json") for r in results])
            if results
            else "unverified"
        )

        inputs = [
            self._artifact(
                context.project_dir / "spine.yaml",
                context.project_dir,
                "solver-input",
                "application/yaml",
            )
        ]
        if workshop_path is not None and workshop_path.is_file():
            try:
                rel = (
                    workshop_path.resolve()
                    .relative_to(context.project_dir.resolve())
                    .as_posix()
                )
                inputs.append(
                    Artifact(
                        path=rel,
                        sha256=sha256_file(workshop_path),
                        media_type="application/yaml",
                        role="workshop-profile",
                    )
                )
            except ValueError:
                # Portable workshop profiles commonly live outside the product repo; record hash in metadata & run.workshop_sha256.
                pass

        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=[report_artifact],
            inputs=inputs,
            metadata={
                "verification_status": verification_status,
                "workshop_id": workshop.id,
                "workshop_name": workshop.name,
                "workshop_sha256": workshop_sha256,
                "summary": evaluation["summary"],
            },
            command=["workshop_dfm", workshop.id],
        )
