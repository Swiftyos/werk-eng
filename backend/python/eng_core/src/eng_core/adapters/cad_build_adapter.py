"""Shared subprocess boundary for parametric CAD build implementations."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any, cast

from ..geometry import BuiltNode, Geometry, json_value
from ..models import Node
from ..spine import merged_parameters
from .base import AdapterError


class SubprocessCadBuildAdapter:
    _service: Any = None

    def __call__(
        self,
        param_overrides: dict[str, Any] | None = None,
        save_to_spine: bool = False,
        export_glb: bool = True,
        export_step: bool = True,
    ) -> dict[str, Any]:
        if self._service is None:
            raise RuntimeError("CAD build adapter is not bound to an EngineeringService instance")
        return self._service._run_cad_build(
            param_overrides=param_overrides,
            save_to_spine=save_to_spine,
            export_glb=export_glb,
            export_step=export_step,
        )

    """Execute one internal CAD implementation behind the public cad_build port."""

    name = "cad_build"
    implementation_name = "unknown"
    display_name = "CAD"
    runner_filename = ""
    version = "0.1.0"
    requires_build = True

    def __init__(self) -> None:
        self._runner = Path(__file__).with_name(self.runner_filename).resolve()
        self.run_metadata: dict[str, Any] = {}
        self._last_run_dir: Path | None = None

    def reset_run_metadata(self) -> None:
        self.run_metadata = {}
        self._last_run_dir = None

    def _begin_run_dir(self, run_dir: Path) -> None:
        if self._last_run_dir != run_dir:
            self.run_metadata = {}
            self._last_run_dir = run_dir

    @staticmethod
    def _bounded_output(value: str | bytes | None, limit: int = 2000) -> str:
        if value is None:
            return ""
        text = (
            value.decode("utf-8", errors="replace")
            if isinstance(value, bytes)
            else value
        ).strip()
        if len(text) <= limit:
            return text
        return text[:limit] + f"... [truncated {len(text) - limit} chars]"

    @staticmethod
    def _request_context(request: dict[str, Any]) -> str:
        parts: list[str] = []
        if request.get("operation"):
            parts.append(f"operation={request['operation']!r}")
        if request.get("node_id"):
            parts.append(f"node_id={request['node_id']!r}")
        if request.get("script"):
            parts.append(f"script={request['script']!r}")
        return ", ".join(parts)

    def _format_streams(
        self, stderr: str | bytes | None, stdout: str | bytes | None
    ) -> str:
        err = self._bounded_output(stderr)
        out = self._bounded_output(stdout)
        parts: list[str] = []
        if err:
            parts.append(f"stderr: {err}")
        if out:
            parts.append(f"stdout: {out}")
        return "; ".join(parts) or "no output"

    def _environment(self) -> dict[str, str]:
        environment = os.environ.copy()
        source_root = str(Path(__file__).resolve().parents[2])
        environment["PYTHONPATH"] = source_root + (
            os.pathsep + environment["PYTHONPATH"]
            if environment.get("PYTHONPATH")
            else ""
        )
        return environment

    def _execute(
        self, request: dict[str, Any], project_dir: Path, timeout: float
    ) -> dict[str, Any]:
        request_path = Path(request["request_path"])
        request_path.parent.mkdir(parents=True, exist_ok=True)
        request_path.write_text(json.dumps(request, indent=2) + "\n", encoding="utf-8")
        command = [sys.executable, str(self._runner), "--request", str(request_path)]
        try:
            completed = subprocess.run(
                command,
                cwd=project_dir,
                env=self._environment(),
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            ctx = self._request_context(request)
            streams = self._format_streams(exc.stderr, exc.stdout)
            raise AdapterError(
                f"{self.display_name} exceeded {timeout}s ({ctx}; {streams})"
            ) from exc
        if completed.returncode != 0:
            ctx = self._request_context(request)
            streams = self._format_streams(completed.stderr, completed.stdout)
            raise AdapterError(
                f"{self.display_name} runner failed ({completed.returncode}) "
                f"for {ctx}: {streams}"
            )
        try:
            payload: object = json.loads(completed.stdout)
        except json.JSONDecodeError as exc:
            ctx = self._request_context(request)
            streams = self._format_streams(completed.stderr, completed.stdout)
            raise AdapterError(
                f"{self.display_name} runner returned invalid JSON for {ctx}: {streams}"
            ) from exc
        if not isinstance(payload, dict):
            raise AdapterError(
                f"{self.display_name} runner returned a non-object JSON response"
            )
        result = cast(dict[str, Any], payload)
        for key in ("solidcraft_version", "solidcraft_mcp_protocol"):
            if key in result:
                self.run_metadata[key] = result[key]
        return result

    def build_node(self, node: Node, project_dir: Path, run_dir: Path) -> BuiltNode:
        self._begin_run_dir(run_dir)
        if node.source is None:
            raise AdapterError(f"Node {node.id!r} has no generative source")
        output_dir = run_dir / "geometry" / node.id
        output_dir.mkdir(parents=True, exist_ok=True)
        step_path = output_dir / f"{node.id}.step"
        mesh_path = output_dir / f"{node.id}.mesh.json"
        request_path = output_dir / "request.json"
        request = {
            "request_path": str(request_path),
            "operation": "build",
            "script": str((project_dir / node.source.script).resolve()),
            "entrypoint": node.source.entrypoint,
            "parameters": json_value(merged_parameters(node)),
            "args": node.source.args,
            "length_unit": node.source.length_unit,
            # Viewport meshes favor visual fidelity; authoritative STEP is unchanged.
            "mesh_relative_tolerance": 0.0001,
            "mesh_angular_tolerance": 0.05,
            "mesh_quality": "finest",
            "step_path": str(step_path),
            "mesh_path": str(mesh_path),
            "node_id": node.id,
            "timeout_seconds": node.source.timeout_seconds,
        }
        response = self._execute(request, project_dir, node.source.timeout_seconds)
        if not step_path.is_file():
            raise AdapterError(
                f"{self.display_name} runner did not produce STEP output for node {node.id!r}: {step_path}"
            )
        if not mesh_path.is_file():
            raise AdapterError(
                f"{self.display_name} runner did not produce mesh output for node {node.id!r}: {mesh_path}"
            )
        try:
            mesh_payload = json.loads(mesh_path.read_text(encoding="utf-8"))
            geometry = Geometry.from_dict(mesh_payload)
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise AdapterError(
                f"{self.display_name} runner produced unreadable mesh JSON for node {node.id!r}: {exc}"
            ) from exc
        raw_design = response.get("design_path")
        native_path = (
            Path(raw_design)
            if isinstance(raw_design, str) and Path(raw_design).is_file()
            else None
        )
        return BuiltNode(
            node=node,
            step_path=step_path,
            native_path=native_path,
            geometry=geometry,
        )

    def assemble_node(
        self,
        node: Node,
        children: list[BuiltNode],
        project_dir: Path,
        run_dir: Path,
        own: BuiltNode | None = None,
    ) -> BuiltNode:
        self._begin_run_dir(run_dir)
        output_dir = run_dir / "geometry" / node.id
        output_dir.mkdir(parents=True, exist_ok=True)
        step_path = output_dir / f"{node.id}.step"
        request_path = output_dir / "request.json"
        child_rows = []
        if own is not None:
            if own.step_path is None:
                raise AdapterError(f"Source node {own.node.id!r} has no STEP artifact")
            # A node transform positions the node in its parent, not its own local geometry.
            child_rows.append(
                {
                    "node_id": own.node.id,
                    "step_path": str(own.step_path),
                    "transform": {},
                    "length_unit": own.node.source.length_unit
                    if own.node.source
                    else "mm",
                }
            )
        for child in children:
            if child.step_path is None:
                raise AdapterError(f"Child {child.node.id!r} has no STEP artifact")
            child_rows.append(
                {
                    "node_id": child.node.id,
                    "step_path": str(child.step_path),
                    "transform": json_value(child.node.transform),
                    "length_unit": child.node.source.length_unit
                    if child.node.source
                    else "mm",
                }
            )
        request = {
            "request_path": str(request_path),
            "operation": "assemble",
            "children": child_rows,
            "step_path": str(step_path),
            "node_id": node.id,
            "length_unit": node.source.length_unit if node.source else "mm",
            "timeout_seconds": node.source.timeout_seconds if node.source else 120,
        }
        timeout = node.source.timeout_seconds if node.source else 120
        response = self._execute(request, project_dir, timeout)
        if not step_path.is_file():
            raise AdapterError(
                f"{self.display_name} runner did not produce assembly STEP output for node {node.id!r}: {step_path}"
            )
        raw_design = response.get("design_path")
        native_path = (
            Path(raw_design)
            if isinstance(raw_design, str) and Path(raw_design).is_file()
            else None
        )
        return BuiltNode(
            node=node,
            step_path=step_path,
            native_path=native_path,
            children=children,
        )
