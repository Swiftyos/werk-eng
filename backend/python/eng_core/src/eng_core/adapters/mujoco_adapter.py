"""MuJoCo dynamics adapter; MJCF and robot knowledge stay in the project workspace."""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from ..models import Artifact, Quantity, RequirementResult
from ..spine import merged_parameters, requirement_rows, sha256_file
from ..units import as_quantity
from .artifact_refs import resolve_artifact_reference
from .base import AdapterContext, AdapterError, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionOutcome,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    format_execution_error,
    read_json_report,
    requirement_matches_adapter,
)


@dataclass(frozen=True)
class MuJoCoConfig:
    script: str
    entrypoint: str = "build"
    args: dict[str, Any] | None = None
    duration_seconds: float = 1.0
    timestep_seconds: float = 0.002
    timeout_seconds: float = 120.0
    max_steps: int = 100_000
    trajectory_stride: int = 1
    control_entrypoint: str | None = None
    build_artifacts: dict[str, Any] | None = None

    @classmethod
    def from_spine(
        cls, spine: Any, overrides: dict[str, Any] | None = None
    ) -> MuJoCoConfig:
        raw = dict(adapter_config(spine, "robotics_sim", {}))
        raw.update(overrides or {})
        if not raw:
            raise AdapterError(
                "MuJoCo requires project metadata.robotics_sim or equivalent root metadata"
            )
        raw_build_artifacts = raw.get("build_artifacts")
        if "build_artifacts" in raw and not isinstance(raw_build_artifacts, dict):
            raise AdapterError("MuJoCo build_artifacts must be an object")
        try:
            duration = float(
                as_quantity(raw.get("duration", {"value": 1, "unit": "s"}))
                .to("s")
                .magnitude
            )
            timestep = float(
                as_quantity(raw.get("timestep", {"value": 0.002, "unit": "s"}))
                .to("s")
                .magnitude
            )
            config = cls(
                script=str(raw["script"]),
                entrypoint=str(raw.get("entrypoint", "build")),
                args=dict(raw.get("args", {})),
                duration_seconds=duration,
                timestep_seconds=timestep,
                timeout_seconds=float(raw.get("timeout_seconds", 120)),
                max_steps=int(raw.get("max_steps", 100_000)),
                trajectory_stride=int(raw.get("trajectory_stride", 1)),
                control_entrypoint=str(raw["control_entrypoint"])
                if raw.get("control_entrypoint")
                else None,
                build_artifacts=dict(raw_build_artifacts)
                if raw_build_artifacts is not None
                else None,
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise AdapterError(f"Invalid MuJoCo configuration: {exc}") from exc
        if (
            not config.script
            or Path(config.script).is_absolute()
            or ".." in Path(config.script).parts
        ):
            raise AdapterError("MuJoCo script must be a safe project-relative path")
        if (
            config.duration_seconds <= 0
            or config.timestep_seconds <= 0
            or config.timeout_seconds <= 0
        ):
            raise AdapterError(
                "MuJoCo duration, timestep, and timeout must be positive"
            )
        if config.max_steps < 1 or config.trajectory_stride < 1:
            raise AdapterError(
                "MuJoCo max_steps and trajectory_stride must be positive"
            )
        if (
            config.control_entrypoint is not None
            and not config.control_entrypoint.isidentifier()
        ):
            raise AdapterError("MuJoCo control_entrypoint must be a Python identifier")
        return config


class RoboticsSimAdapter:
    name = "robotics_sim"
    implementation_name = "mujoco"
    version = "0.3.0"
    domain = "dynamics"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        spec = ExecutionSpec(
            adapter=self.implementation_name,
            domain=self.domain,
            python_packages=("mujoco",),
            docker_image=None,
            install_hint="Install MuJoCo Python bindings: pip install mujoco",
        )
        availability = self.runtime.probe(spec, backend=backend)  # type: ignore[arg-type]
        return replace(availability, adapter=self.name)

    def source_paths(self, spine: Any) -> list[str]:
        raw = adapter_config(spine, self.name, {})
        return [str(raw["script"])] if raw.get("script") else []

    def _artifact(
        self, path: Path, project_dir: Path, role: str, media_type: str
    ) -> Artifact:
        return Artifact(
            path=path.resolve().relative_to(project_dir).as_posix(),
            sha256=sha256_file(path),
            media_type=media_type,
            role=role,
        )

    def _resolve_build_artifacts(
        self, config: MuJoCoConfig, context: AdapterContext, project_dir: Path
    ) -> tuple[dict[str, dict[str, str]], dict[str, dict[str, str]], list[Artifact]]:
        """Resolve declared CAD outputs without trusting project-supplied paths."""

        declarations = config.build_artifacts
        if declarations is None:
            return {}, {}, []
        worker_artifacts: dict[str, dict[str, str]] = {}
        descriptors: dict[str, dict[str, str]] = {}
        inputs: list[Artifact] = []
        for alias, declaration in declarations.items():
            if not isinstance(alias, str) or not alias:
                raise AdapterError(
                    "MuJoCo build artifact aliases must be nonempty strings"
                )
            if not isinstance(declaration, dict):
                raise AdapterError(f"MuJoCo build artifact {alias!r} must be an object")
            unknown = set(declaration) - {"role", "path", "run_id", "sha256"}
            if unknown:
                raise AdapterError(
                    f"MuJoCo build artifact {alias!r} has unknown fields: "
                    + ", ".join(sorted(map(str, unknown)))
                )
            role = declaration.get("role")
            if not isinstance(role, str) or not role:
                raise AdapterError(
                    f"MuJoCo build artifact {alias!r} requires a nonempty role"
                )
            if "run_id" in declaration:
                run_id = declaration["run_id"]
            else:
                run_id = context.parameters.get("build_run_id")
                if run_id is None:
                    raise AdapterError(
                        f"MuJoCo build artifact {alias!r} omits run_id; "
                        "context.parameters['build_run_id'] from force_build is required"
                    )
            reference = {"run_id": run_id}
            for key in ("path", "sha256"):
                if key in declaration:
                    reference[key] = declaration[key]
            resolved = resolve_artifact_reference(
                project_dir, reference, role=role, adapter="cad_build"
            )
            descriptor = resolved.descriptor(project_dir)
            descriptors[alias] = descriptor
            worker_artifacts[alias] = {
                "path": str(resolved.path.resolve()),
                "project_path": descriptor["path"],
                "sha256": descriptor["sha256"],
                "role": descriptor["role"],
                "media_type": descriptor["media_type"],
                "run_id": descriptor["run_id"],
                "run_adapter": descriptor["run_adapter"],
            }
            inputs.append(resolved.artifact)
        return worker_artifacts, descriptors, inputs

    def run(self, context: AdapterContext) -> AdapterResult:
        overrides = context.parameters.get("mujoco", {})
        if not isinstance(overrides, dict):
            raise AdapterError("MuJoCo run parameter 'mujoco' must be an object")
        config = MuJoCoConfig.from_spine(context.spine, overrides)
        project_dir = context.project_dir.resolve()
        worker_artifacts, build_descriptors, build_inputs = (
            self._resolve_build_artifacts(config, context, project_dir)
        )
        script = (project_dir / config.script).resolve()
        try:
            script.relative_to(project_dir)
        except ValueError as exc:
            raise AdapterError("MuJoCo script is outside the project") from exc
        if not script.is_file():
            raise AdapterError(f"MuJoCo script is missing: {config.script}")
        model_path = context.run_dir / "model.mjcf"
        trajectory_path = context.run_dir / "trajectory.json"
        report_path = context.run_dir / "mujoco-report.json"
        request_path = context.run_dir / "mujoco-request.json"
        steps = min(
            config.max_steps,
            int(math.ceil(config.duration_seconds / config.timestep_seconds)),
        )
        request: dict[str, Any] = {
            "adapter": self.name,
            "implementation_name": self.implementation_name,
            "project_dir": str(project_dir),
            "script": str(script),
            "entrypoint": config.entrypoint,
            "control_entrypoint": config.control_entrypoint,
            "parameters": merged_parameters(context.spine.root),
            "args": config.args or {},
            "timestep_seconds": config.timestep_seconds,
            "steps": steps,
            "trajectory_stride": config.trajectory_stride,
            "model_path": str(model_path),
            "trajectory_path": str(trajectory_path),
            "report_path": str(report_path),
            "requirements": [
                row
                for row in requirement_rows(context.spine)
                if requirement_matches_adapter(row, self.name)
            ],
        }
        if config.build_artifacts is not None:
            request["artifacts"] = worker_artifacts
            request["build_artifacts_declared"] = True
        request_path.write_text(
            json.dumps(request, indent=2, default=str) + "\n", encoding="utf-8"
        )
        worker = Path(__file__).with_name("mujoco_worker.py").resolve()
        command = [sys.executable, str(worker), "--request", str(request_path)]
        environment = os.environ.copy()
        source_root = str(Path(__file__).resolve().parents[2])
        environment["PYTHONPATH"] = source_root + (
            os.pathsep + environment["PYTHONPATH"]
            if environment.get("PYTHONPATH")
            else ""
        )
        try:
            completed = subprocess.run(
                command,
                cwd=project_dir,
                env=environment,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=config.timeout_seconds,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise AdapterError(f"MuJoCo exceeded {config.timeout_seconds}s") from exc
        except OSError as exc:
            raise AdapterError(f"MuJoCo worker failed to launch: {exc}") from exc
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
        report_artifact = self._artifact(
            report_path, project_dir, "solver-report", "application/json"
        )
        for result in results:
            result.evidence = [report_artifact.path]
        inputs = [
            *build_inputs,
            self._artifact(script, project_dir, "solver-input", "text/x-python"),
            self._artifact(
                project_dir / "spine.yaml",
                project_dir,
                "solver-input",
                "application/yaml",
            ),
            self._artifact(
                request_path, project_dir, "solver-request", "application/json"
            ),
        ]
        outputs = [
            report_artifact,
            self._artifact(model_path, project_dir, "mujoco-mjcf", "application/xml"),
            self._artifact(
                trajectory_path, project_dir, "mujoco-trajectory", "application/json"
            ),
        ]
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=outputs,
            inputs=inputs,
            metadata={
                "verification_status": report["verification_status"],
                "dynamics_adapter": self.name,
                "model_path": outputs[1].path,
                "trajectory_path": outputs[2].path,
                "steps": report["steps"],
                "mujoco_version": report["mujoco_version"],
                "control_entrypoint": config.control_entrypoint,
                **(
                    {"build_artifacts": build_descriptors}
                    if config.build_artifacts is not None
                    else {}
                ),
            },
            command=command,
        )
