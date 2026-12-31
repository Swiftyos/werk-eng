"""Ports for build, solver, and optimization adapters."""

from __future__ import annotations

import inspect
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from ..geometry import BuiltNode
from ..models import Artifact, Quantity, RequirementResult, Spine
from ..workshop import WorkshopProfile


class AdapterError(RuntimeError):
    """An adapter could not produce a trustworthy result."""


def _invoke_source_hook(
    hook: Any,
    spine: Spine,
    project_dir: str | Path,
    parameters: dict[str, Any] | None,
) -> Any:
    try:
        signature_parameters = inspect.signature(hook).parameters.values()
    except (TypeError, ValueError):
        return hook(spine)
    supports_kwargs = any(
        parameter.kind == inspect.Parameter.VAR_KEYWORD
        for parameter in signature_parameters
    )
    names = {parameter.name for parameter in signature_parameters}
    kwargs: dict[str, Any] = {}
    if supports_kwargs or "project_dir" in names:
        kwargs["project_dir"] = project_dir
    if supports_kwargs or "parameters" in names:
        kwargs["parameters"] = parameters or {}
    return hook(spine, **kwargs)


def source_paths_for(
    adapter: Any,
    spine: Spine,
    project_dir: str | Path,
    parameters: dict[str, Any] | None = None,
) -> list[str]:
    """Call an optional source hook with the effective run context it supports."""
    source_fn = getattr(adapter, "source_paths", None)
    if not callable(source_fn):
        return []
    return list(_invoke_source_hook(source_fn, spine, project_dir, parameters))


def external_source_hashes_for(
    adapter: Any,
    spine: Spine,
    project_dir: str | Path,
    parameters: dict[str, Any] | None = None,
) -> dict[str, str]:
    """Hash explicitly declared sources outside the project workspace."""
    source_fn = getattr(adapter, "external_source_hashes", None)
    if not callable(source_fn):
        return {}
    return dict(_invoke_source_hook(source_fn, spine, project_dir, parameters))


@dataclass
class AdapterContext:
    project_dir: Path
    run_dir: Path
    spine: Spine
    build: BuiltNode | None = None
    parameters: dict[str, Any] = field(default_factory=dict)
    workshop: WorkshopProfile | None = None
    workshop_path: Path | None = None
    workshop_sha256: str | None = None


@dataclass
class AdapterResult:
    metrics: dict[str, Quantity] = field(default_factory=dict)
    requirement_results: list[RequirementResult] = field(default_factory=list)
    artifacts: list[Artifact] = field(default_factory=list)
    inputs: list[Artifact] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)
    command: list[str] = field(default_factory=list)


class SolverAdapter(Protocol):
    name: str
    version: str
    domain: str
    requires_build: bool = True

    def probe_availability(self, backend: str = "auto") -> Any:
        """Return structured availability status (AdapterAvailability or dict)."""

    def run(self, context: AdapterContext) -> AdapterResult:
        """Execute in an isolated process or container and return provenance-rich results."""


class AdapterRegistry:
    def __init__(self) -> None:
        self._adapters: dict[str, SolverAdapter] = {}

    def register(self, adapter: SolverAdapter) -> None:
        name = adapter.name
        existing = self._adapters.get(name)
        if existing is not None and existing is not adapter:
            raise AdapterError(f"Duplicate functional adapter {name!r}")
        self._adapters[name] = adapter

    def get(self, name: str) -> SolverAdapter:
        try:
            return self._adapters[name]
        except KeyError as exc:
            raise AdapterError(
                f"Unknown adapter {name!r}; available: {', '.join(sorted(self._adapters))}"
            ) from exc

    def names(self) -> list[str]:
        return sorted(self._adapters)

    def all(self) -> list[SolverAdapter]:
        return [self._adapters[name] for name in sorted(self._adapters)]

    def probe(self, name: str, backend: str = "auto") -> dict[str, Any]:
        adapter = self.get(name)
        probe_fn = getattr(adapter, "probe_availability", None)
        if callable(probe_fn):
            status = probe_fn(backend=backend)
            return status.to_dict() if hasattr(status, "to_dict") else dict(status)
        return {
            "adapter": adapter.name,
            "domain": getattr(adapter, "domain", "general"),
            "available": True,
            "backend": "native",
            "binary_or_package": "eng-core",
            "version": adapter.version,
            "docker_image": None,
            "install_hint": "Built into eng-core.",
        }

    def probe_all(self, backend: str = "auto") -> list[dict[str, Any]]:
        return [self.probe(name, backend=backend) for name in self.names()]
