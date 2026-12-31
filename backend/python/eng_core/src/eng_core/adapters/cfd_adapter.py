"""Functional CFD adapter dispatching to configured solver implementations."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

from .base import AdapterContext, AdapterError, AdapterResult, source_paths_for
from .openfoam_adapter import _OpenFOAMRunner
from .runtime import AdapterAvailability, ExecutionRuntime
from .su2_adapter import _SU2Runner

__all__ = ["CfdAdapter"]


class CfdAdapter:
    """Expose CFD capabilities through a functional name and a selected tool."""

    version = "0.2.0"
    domain = "cfd"
    requires_build = False
    _runner_types: dict[str, type[_OpenFOAMRunner] | type[_SU2Runner]] = {
        "openfoam": _OpenFOAMRunner,
        "su2": _SU2Runner,
    }

    def __init__(
        self,
        name: str = "cfd",
        implementation_name: str = "openfoam",
        runtime: ExecutionRuntime | None = None,
    ) -> None:
        try:
            runner_type = self._runner_types[implementation_name]
        except KeyError as exc:
            raise AdapterError(
                f"Unsupported CFD implementation_name {implementation_name!r}; "
                "expected 'openfoam' or 'su2'"
            ) from exc
        self.name = name
        self.implementation_name = implementation_name
        self.runtime = runtime or ExecutionRuntime()
        self._runner: _OpenFOAMRunner | _SU2Runner = runner_type(
            runtime=self.runtime, name=self.name
        )
        self.version = self._runner.version

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self._runner.probe_availability(backend=backend)
        return replace(availability, adapter=self.name)

    def source_paths(
        self,
        spine: Any,
        project_dir: str | Path | None = None,
        parameters: dict[str, Any] | None = None,
    ) -> list[str]:
        """Delegate source hashing without changing SU2's behavior."""
        root = Path(project_dir) if project_dir is not None else Path.cwd()
        return source_paths_for(self._runner, spine, root, parameters)

    def run(self, context: AdapterContext) -> AdapterResult:
        return self._runner.run(context)
