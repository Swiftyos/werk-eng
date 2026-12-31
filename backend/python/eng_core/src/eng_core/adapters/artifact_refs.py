"""Resolve immutable, hash-checked artifacts produced by earlier project runs."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..models import Artifact
from ..spine import sha256_file
from .base import AdapterError
from .runtime import safe_project_path

_RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")


@dataclass(frozen=True)
class ResolvedArtifact:
    """One recorded output whose producing run and current bytes were validated."""

    path: Path
    artifact: Artifact
    run_id: str
    run_adapter: str
    run_metadata: dict[str, Any]

    def descriptor(self, project_dir: Path) -> dict[str, str]:
        """Return a worker-safe description without trusting model-provided paths."""

        return {
            "path": self.path.resolve().relative_to(project_dir.resolve()).as_posix(),
            "sha256": self.artifact.sha256,
            "role": self.artifact.role,
            "media_type": self.artifact.media_type,
            "run_id": self.run_id,
            "run_adapter": self.run_adapter,
        }


def _run_manifest(project_dir: Path, run_id: str) -> dict[str, Any]:
    if not isinstance(run_id, str) or not _RUN_ID.fullmatch(run_id):
        raise AdapterError(f"Invalid referenced run ID: {run_id!r}")
    manifest_path = project_dir / "runs" / run_id / "run.json"
    if not manifest_path.is_file():
        raise AdapterError(f"Referenced run not found: {run_id}")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise AdapterError(f"Referenced run manifest is unreadable: {run_id}") from exc
    if not isinstance(manifest, dict) or manifest.get("run_id") != run_id:
        raise AdapterError(f"Referenced run manifest has a mismatched ID: {run_id}")
    if manifest.get("status") != "succeeded":
        raise AdapterError(f"Referenced run did not succeed: {run_id}")
    return manifest


def _recorded_artifact(value: Any, label: str) -> Artifact:
    try:
        return Artifact.model_validate(value)
    except (TypeError, ValueError) as exc:
        raise AdapterError(f"Invalid {label} artifact record") from exc


def _checked_path(project_dir: Path, artifact: Artifact, label: str) -> Path:
    raw = Path(artifact.path)
    if raw.is_absolute() or ".." in raw.parts:
        raise AdapterError(f"Unsafe {label} artifact path: {artifact.path!r}")
    if raw.parts[:2] == ("artifacts", "latest"):
        raise AdapterError("Mutable artifacts/latest references are not allowed")
    try:
        path = safe_project_path(project_dir, artifact.path)
    except ValueError as exc:
        raise AdapterError(f"Unsafe {label} artifact path: {artifact.path!r}") from exc
    if not path.is_file():
        raise AdapterError(f"Referenced {label} artifact is missing: {artifact.path}")
    if sha256_file(path) != artifact.sha256:
        raise AdapterError(f"Referenced {label} artifact changed: {artifact.path}")
    return path


def _validate_run_sources(project_dir: Path, manifest: dict[str, Any]) -> None:
    run_id = str(manifest["run_id"])
    spine_path = project_dir / "spine.yaml"
    recorded_spine = manifest.get("spine_sha256")
    if not isinstance(recorded_spine, str) or not spine_path.is_file():
        raise AdapterError(f"Referenced run has no valid spine hash: {run_id}")
    if sha256_file(spine_path) != recorded_spine:
        raise AdapterError(f"Referenced run is stale for the current spine: {run_id}")

    source_hashes = manifest.get("source_hashes", {})
    if not isinstance(source_hashes, dict):
        raise AdapterError(f"Referenced run has invalid source hashes: {run_id}")
    for raw_path, expected in source_hashes.items():
        if not isinstance(raw_path, str) or not isinstance(expected, str):
            raise AdapterError(f"Referenced run has invalid source hashes: {run_id}")
        source = Artifact(
            path=raw_path,
            sha256=expected,
            media_type="application/octet-stream",
            role="source",
        )
        _checked_path(project_dir, source, "source")

    inputs = manifest.get("inputs", [])
    if not isinstance(inputs, list):
        raise AdapterError(f"Referenced run has invalid inputs: {run_id}")
    for value in inputs:
        artifact = _recorded_artifact(value, "input")
        _checked_path(project_dir, artifact, "input")


def resolve_run_artifact(
    project_dir: str | Path,
    run_id: str,
    *,
    role: str,
    path: str | None = None,
    adapter: str | None = None,
    sha256: str | None = None,
) -> ResolvedArtifact:
    """Resolve one output and reject stale, ambiguous, or modified references."""

    root = Path(project_dir).resolve()
    manifest = _run_manifest(root, run_id)
    run_adapter = manifest.get("adapter")
    if not isinstance(run_adapter, str):
        raise AdapterError(f"Referenced run has no adapter name: {run_id}")
    if adapter is not None and run_adapter != adapter:
        raise AdapterError(
            f"Referenced run {run_id} uses adapter {run_adapter!r}, not {adapter!r}"
        )
    _validate_run_sources(root, manifest)

    outputs = manifest.get("outputs", [])
    if not isinstance(outputs, list):
        raise AdapterError(f"Referenced run has invalid outputs: {run_id}")
    matches: list[Artifact] = []
    for value in outputs:
        artifact = _recorded_artifact(value, "output")
        if artifact.role != role:
            continue
        if path is not None and artifact.path != path:
            continue
        if sha256 is not None and artifact.sha256 != sha256:
            continue
        matches.append(artifact)
    if len(matches) != 1:
        detail = f" role {role!r}" + (f" and path {path!r}" if path else "")
        raise AdapterError(
            f"Expected exactly one output from run {run_id} with{detail}; "
            f"found {len(matches)}"
        )
    artifact = matches[0]
    resolved = _checked_path(root, artifact, "output")
    run_metadata = manifest.get("metadata", {})
    if not isinstance(run_metadata, dict):
        raise AdapterError(f"Referenced run has invalid metadata: {run_id}")
    return ResolvedArtifact(
        path=resolved,
        artifact=artifact,
        run_id=run_id,
        run_adapter=run_adapter,
        run_metadata=run_metadata,
    )


def resolve_artifact_reference(
    project_dir: str | Path,
    reference: Any,
    *,
    role: str,
    adapter: str | None = None,
) -> ResolvedArtifact:
    """Resolve ``{run_id, path?, sha256?}`` from adapter configuration."""

    if not isinstance(reference, Mapping):
        raise AdapterError("Artifact reference must be an object with a run_id")
    if set(reference) - {"run_id", "path", "sha256"}:
        raise AdapterError("Artifact reference accepts only run_id, path, and sha256")
    run_id = reference.get("run_id")
    path = reference.get("path")
    sha256 = reference.get("sha256")
    if not isinstance(run_id, str):
        raise AdapterError("Artifact reference run_id must be a string")
    if path is not None and not isinstance(path, str):
        raise AdapterError("Artifact reference path must be a string")
    if sha256 is not None and not isinstance(sha256, str):
        raise AdapterError("Artifact reference sha256 must be a string")
    return resolve_run_artifact(
        project_dir,
        run_id,
        role=role,
        path=path,
        adapter=adapter,
        sha256=sha256,
    )
