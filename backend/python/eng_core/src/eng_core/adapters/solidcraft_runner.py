"""Isolated SolidCraft MCP project-script runner and STEP/STL exporter."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib.util
import io
import json
import math
import struct
import sys
import threading
import traceback
from collections.abc import Awaitable, Callable, Coroutine, Iterable
from contextlib import AsyncExitStack
from pathlib import Path
from types import TracebackType
from typing import Any, TypeVar

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from pint import UnitRegistry
from solidcraft import find_cli
from solidcraft._encode import plain as _sc_plain
from solidcraft._generated.commands import Commands as _SolidCraftCommands
from solidcraft._session import COMMAND_NULLABLE as _SC_COMMAND_NULLABLE
from solidcraft._session import _arguments as _sc_arguments

ureg = UnitRegistry()
T = TypeVar("T")

_BOOLEAN_RETRY_MARKERS = (
    "boolean retry",
    "temporary coincident-face separation",
    "tool displacement",
)

_NAME_CREATING_COMMANDS = frozenset({
    "sketch.create",
    "sketch.new",
    "component.create",
    "component.new",
    "joint.create",
})


class SolidCraftMcpTransportError(RuntimeError):
    """The MCP connection failed and its session must not be reused."""


class SolidCraftMcpTimeoutError(SolidCraftMcpTransportError):
    """An MCP operation exceeded its configured timeout."""


class SolidCraftNameCollisionError(ValueError):
    """A duplicate SolidCraft body, sketch, or feature name was claimed."""


class SolidCraftBooleanRetryError(RuntimeError):
    """SolidCraft reported a silent Boolean retry warning in strict mode."""


def _json_value(value: Any) -> Any:
    if hasattr(value, "magnitude") and hasattr(value, "units"):
        return {"value": float(value.magnitude), "unit": str(value.units)}
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, dict):
        return {str(key): _json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_value(item) for item in value]
    if hasattr(value, "tolist") and callable(value.tolist):
        return _sc_plain(value)
    return value


def _command_param_value(value: Any) -> Any:
    """Convert Pint Quantities to mm/deg scalars for SolidCraft commands, preserving arrays."""
    if hasattr(value, "magnitude") and hasattr(value, "units"):
        try:
            return float(value.to("mm").magnitude)
        except Exception:
            try:
                return float(value.to("deg").magnitude)
            except Exception:
                return float(value.magnitude)
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, dict):
        return {str(key): _command_param_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_command_param_value(item) for item in value]
    return value


def _extract_boolean_retry_warnings(payload: Any) -> list[str]:
    """Walk a structured MCP response for SolidCraft Boolean retry warnings."""
    found: list[str] = []

    def _walk(node: Any) -> None:
        if isinstance(node, str):
            lower = node.lower()
            if any(marker in lower for marker in _BOOLEAN_RETRY_MARKERS):
                found.append(node)
        elif isinstance(node, dict):
            for val in node.values():
                _walk(val)
        elif isinstance(node, (list, tuple)):
            for item in node:
                _walk(item)

    _walk(payload)
    return found


def _body_snapshot(measure: dict[str, Any]) -> dict[str, dict[str, Any]]:
    snapshot: dict[str, dict[str, Any]] = {}
    bodies = measure.get("bodies")
    if not isinstance(bodies, list):
        return snapshot
    for idx, body in enumerate(bodies):
        if not isinstance(body, dict):
            continue
        name = str(body.get("name") or f"body_{idx}")
        snapshot[name] = {
            "volume_mm3": body.get("volume_mm3"),
            "area_mm2": body.get("area_mm2"),
            "closed": body.get("closed"),
            "bbox": body.get("bbox"),
            "faces": body.get("faces"),
        }
    return snapshot


def _format_changes(
    before: dict[str, dict[str, Any]], after: dict[str, dict[str, Any]]
) -> str:
    lines: list[str] = []
    for name, info in after.items():
        vol = info.get("volume_mm3")
        vol_s = f"{float(vol):.2f} mm^3" if isinstance(vol, (int, float)) else "?"
        closed_s = "closed" if info.get("closed") is True else "OPEN"
        if name not in before:
            lines.append(f"+ {name}: {vol_s} ({closed_s})")
        elif before[name] != info:
            prev_vol = before[name].get("volume_mm3")
            delta_s = ""
            if isinstance(vol, (int, float)) and isinstance(prev_vol, (int, float)):
                delta_s = f" (delta {float(vol) - float(prev_vol):+.2f} mm^3)"
            lines.append(f"~ {name}: {vol_s}{delta_s} ({closed_s})")
    for name in before:
        if name not in after:
            lines.append(f"- {name}")
    return "\n".join(lines) if lines else "(no body changes)"


def _decode_value(value: Any) -> Any:
    if isinstance(value, dict):
        if set(value) == {"value", "unit"} and isinstance(value["unit"], str):
            raw_mag = value["value"]
            if isinstance(raw_mag, bool) or not isinstance(raw_mag, (int, float)):
                raise ValueError(
                    f"Quantity value must be a finite number, got {raw_mag!r}"
                )
            return ureg.Quantity(float(raw_mag), value["unit"].replace("^", "**"))
        return {key: _decode_value(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_decode_value(item) for item in value]
    return value


def _decode_parameters(raw: dict[str, Any]) -> dict[str, Any]:
    return {key: _decode_value(value) for key, value in raw.items()}


def _load_entrypoint(
    script: Path, entrypoint: str, node_id: str | None = None
) -> Callable[..., object]:
    node_label = f" for node {node_id!r}" if node_id else ""
    resolved_script = script.resolve()
    if not resolved_script.is_file():
        raise ValueError(
            f"Project script{node_label} does not exist: {resolved_script}"
        )
    spec = importlib.util.spec_from_file_location(
        "engbench_solidcraft_project", resolved_script
    )
    if spec is None or spec.loader is None:
        raise ValueError(f"Cannot load project script{node_label}: {resolved_script}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    with contextlib.redirect_stdout(sys.stderr):
        spec.loader.exec_module(module)
    function: object = getattr(module, entrypoint, None)
    if not callable(function):
        raise ValueError(
            f"Project script {resolved_script}{node_label} has no callable {entrypoint!r}"
        )
    return function


def _run_user_entrypoint(
    function: Callable[..., Any],
    parameters: dict[str, Any],
    design: SolidCraftMcpSession,
    extra_args: dict[str, Any],
) -> Any:
    with contextlib.redirect_stdout(sys.stderr):
        return function(parameters, design=design, **extra_args)


def _field(value: Any, *names: str) -> Any:
    for name in names:
        if hasattr(value, name):
            return getattr(value, name)
    return None


def _content_text(result: Any) -> str:
    content = _field(result, "content") or []
    return "\n".join(
        text for block in content if isinstance((text := _field(block, "text")), str)
    )


def _tool_payload(result: Any, tool: str, *, preserve_structured: bool = False) -> Any:
    """Check an MCP result before exposing its reply to a caller."""
    text = _content_text(result)
    if bool(_field(result, "isError", "is_error")):
        raise RuntimeError(
            f"SolidCraft MCP {tool} failed: {text or 'unknown tool error'}"
        )
    structured = _field(result, "structuredContent", "structured_content")
    if isinstance(structured, dict):
        if preserve_structured:
            return structured
        return structured.get("result", structured)
    if structured is not None:
        return structured
    if not text:
        raise RuntimeError(f"SolidCraft MCP {tool} returned no result")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return text


def _allowed_paths(paths: Iterable[Path]) -> list[Path]:
    """Resolve existing directories explicitly granted to the MCP server."""
    resolved_paths: list[Path] = []
    for path in paths:
        resolved = path.expanduser().resolve()
        if not resolved.is_dir():
            raise RuntimeError(
                f"SolidCraft MCP allowed path is not an existing directory: {resolved}"
            )
        if resolved not in resolved_paths:
            resolved_paths.append(resolved)
    if not resolved_paths:
        raise RuntimeError("SolidCraft MCP requires at least one allowed directory")
    return resolved_paths


def _mcp_arguments(
    allowed_paths: Iterable[Path], *, all_tools: bool = False
) -> list[str]:
    arguments = [
        "mcp",
        "--headless",
        "--structured",
    ]
    if all_tools:
        arguments.append("--all-tools")
    arguments.extend([
        "--param-check",
        "strict",
    ])
    for path in _allowed_paths(allowed_paths):
        arguments.extend(["--allow-path", str(path)])
    arguments.append("--require-allow-path")
    return arguments


class SolidCraftMcpSession:
    """One persistent headless MCP connection with a typed synchronous script facade."""

    def __init__(
        self,
        allowed_paths: Iterable[Path],
        timeout: float,
        *,
        cwd: str | Path | None = None,
        probe_contracts: bool = True,
        all_tools: bool = False,
        strict_names: bool = True,
        fail_on_boolean_retry: bool = False,
    ) -> None:
        self._allowed_paths = _allowed_paths(allowed_paths)
        self._timeout = timeout
        self._cwd = Path(cwd).expanduser().resolve() if cwd is not None else None
        self._probe_contracts = probe_contracts
        self._all_tools = all_tools
        self._strict_names = strict_names
        self._fail_on_boolean_retry = fail_on_boolean_retry
        self._claimed_body_names: set[str] = set()
        self._claimed_named_entities: dict[str, set[str]] = {}
        self._mark: dict[str, dict[str, Any]] = {}
        self.warnings: list[dict[str, Any]] = []
        self._stack: AsyncExitStack | None = None
        self._client: ClientSession | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._owner_thread: int | None = None
        self.server_version = ""
        self.protocol_version = ""
        self.cmd = _SolidCraftCommands(self._typed_command)

    async def __aenter__(self) -> SolidCraftMcpSession:
        self._loop = asyncio.get_running_loop()
        self._owner_thread = threading.get_ident()
        stack = AsyncExitStack()
        self._stack = stack
        try:
            server = StdioServerParameters(
                command=str(find_cli()),
                args=_mcp_arguments(self._allowed_paths, all_tools=self._all_tools),
                cwd=str(self._cwd) if self._cwd is not None else None,
            )
            read, write = await stack.enter_async_context(stdio_client(server))
            self._client = await stack.enter_async_context(ClientSession(read, write))
            info = await self._wait_for(self._client.initialize(), "initialize")
            server_info = _field(info, "serverInfo", "server_info")
            self.server_version = str(_field(server_info, "version") or "")
            self.protocol_version = str(
                _field(info, "protocolVersion", "protocol_version") or ""
            )
            if not self.server_version:
                raise RuntimeError("SolidCraft MCP did not report its server version")
            if self._probe_contracts:
                await self._wait_for(self._discover_contracts(), "discover_contracts")
            return self
        except BaseException:
            try:
                await stack.aclose()
            except BaseException:
                # Never let stdio/TaskGroup teardown (e.g. BrokenResourceError)
                # mask the original setup error.
                pass
            self._stack = None
            self._client = None
            raise

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        if self._stack is not None:
            try:
                await self._stack.aclose()
            except BaseException:
                if exc is None:
                    raise
                # Preserve the original exception rather than masking it with
                # stdio_client/AnyIO TaskGroup teardown errors.
        self._stack = None
        self._client = None
        self._loop = None
        self._owner_thread = None

    def _require_client(self) -> ClientSession:
        if self._client is None:
            raise RuntimeError("SolidCraft MCP session is not open")
        return self._client

    async def _discover_contracts(self) -> None:
        """Discover tools and command schemas as required for programmatic clients."""
        client = self._require_client()
        tools = await self._wait_for(client.list_tools(), "list_tools")
        names = {tool.name for tool in tools.tools}
        required = (
            {
                "call_command",
                "describe_command",
                "export",
                "list_commands",
                "measure",
                "new_design",
                "save",
            }
            if self._all_tools
            else {
                "batch",
                "call_command",
                "measure",
                "run_script",
            }
        )
        missing = sorted(required - names)
        if missing:
            raise RuntimeError(
                f"SolidCraft MCP server is missing required tools: {missing}"
            )
        await self._call_tool(
            "list_commands",
            {"filter": "file.export_step", "compact": True, "limit": 5},
        )
        for command in ("file.export_step", "file.insert_step"):
            await self._call_tool("describe_command", {"id": command})

    async def _wait_for(self, awaitable: Awaitable[T], name: str) -> T:
        try:
            return await asyncio.wait_for(awaitable, timeout=self._timeout)
        except TimeoutError as exc:
            raise SolidCraftMcpTimeoutError(
                f"SolidCraft MCP {name} exceeded {self._timeout}s"
            ) from exc
        except Exception as exc:
            raise SolidCraftMcpTransportError(
                f"SolidCraft MCP {name} call failed: {exc}"
            ) from exc

    async def _request_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        client = self._require_client()
        return await self._wait_for(client.call_tool(name, arguments), name)

    async def _call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        result = await self._request_tool(name, arguments)
        return _tool_payload(result, name)

    async def list_tools(self) -> list[dict[str, Any]]:
        """Return generic MCP tool contracts without CAD-build probe calls."""
        client = self._require_client()
        response = await self._wait_for(client.list_tools(), "list_tools")
        tools: list[dict[str, Any]] = []
        for tool in response.tools:
            schema = _field(tool, "inputSchema", "input_schema")
            tools.append(
                {
                    "name": str(_field(tool, "name") or ""),
                    "description": str(_field(tool, "description") or ""),
                    "input_schema": dict(schema) if isinstance(schema, dict) else {},
                }
            )
        return tools

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        """Call a generic MCP tool and preserve its complete structured result."""
        if not isinstance(name, str) or not name.strip():
            raise ValueError("CAD MCP tool_name must be a nonempty string")
        if not isinstance(arguments, dict):
            raise ValueError("CAD MCP arguments must be an object")
        result = await self._request_tool(name.strip(), arguments)
        return _tool_payload(result, name, preserve_structured=True)

    async def _object_tool(
        self, name: str, arguments: dict[str, Any]
    ) -> dict[str, Any]:
        payload = await self._call_tool(name, arguments)
        if not isinstance(payload, dict):
            raise RuntimeError(f"SolidCraft MCP {name} returned a non-object result")
        return payload

    def _reset_guards(self) -> None:
        self._claimed_body_names.clear()
        self._claimed_named_entities.clear()
        self._mark = {}
        self.warnings.clear()

    def _check_name_collisions(self, command: str, params: dict[str, Any]) -> None:
        if not self._strict_names:
            return
        body_name = params.get("body_name")
        if isinstance(body_name, str) and body_name.strip():
            key = body_name.strip()
            if key in self._claimed_body_names:
                raise SolidCraftNameCollisionError(
                    f"Duplicate SolidCraft body_name {key!r} in {command}; "
                    "use unique body names to avoid silent renaming"
                )
            self._claimed_body_names.add(key)
        body_names = params.get("body_names")
        if isinstance(body_names, (list, tuple)):
            for item in body_names:
                if isinstance(item, str) and item.strip():
                    key = item.strip()
                    if key in self._claimed_body_names:
                        raise SolidCraftNameCollisionError(
                            f"Duplicate SolidCraft body_name {key!r} in {command}; "
                            "use unique body names to avoid silent renaming"
                        )
                    self._claimed_body_names.add(key)
        if command in _NAME_CREATING_COMMANDS:
            entity_name = params.get("name")
            if isinstance(entity_name, str) and entity_name.strip():
                namespace = command.split(".", 1)[0]
                bucket = self._claimed_named_entities.setdefault(namespace, set())
                key = entity_name.strip()
                if key in bucket:
                    raise SolidCraftNameCollisionError(
                        f"Duplicate SolidCraft {namespace} name {key!r} in {command}; "
                        "duplicate names silently resolve to the first match"
                    )
                bucket.add(key)

    def _record_warnings(self, source: str, payload: Any) -> None:
        for message in _extract_boolean_retry_warnings(payload):
            entry = {"kind": "boolean_retry", "source": source, "message": message}
            self.warnings.append(entry)
            if self._fail_on_boolean_retry:
                raise SolidCraftBooleanRetryError(
                    f"SolidCraft {source} triggered Boolean retry warning: {message}"
                )

    async def new_design(self, name: str) -> None:
        self._reset_guards()
        await self._object_tool("new_design", {"name": name})

    async def call_command(
        self, command: str, params: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        encoded = _json_value(params or {})
        self._check_name_collisions(command, encoded)
        try:
            payload = await self._object_tool(
                "call_command",
                {"id": command, "params": encoded},
            )
            self._record_warnings(command, payload)
            return payload
        except SolidCraftMcpTimeoutError as exc:
            raise SolidCraftMcpTimeoutError(
                f"SolidCraft MCP call_command({command!r}) timed out: {exc}"
            ) from exc
        except SolidCraftMcpTransportError as exc:
            raise SolidCraftMcpTransportError(
                f"SolidCraft MCP call_command({command!r}) transport error: {exc}"
            ) from exc
        except (SolidCraftNameCollisionError, SolidCraftBooleanRetryError):
            raise
        except Exception as exc:
            raise RuntimeError(
                f"SolidCraft MCP call_command({command!r}) failed: {exc}"
            ) from exc

    async def measure_async(
        self, *, summary: bool = False, body: str | None = None
    ) -> dict[str, Any]:
        args: dict[str, Any] = {}
        if summary:
            args["summary"] = True
        if body is not None:
            args["body"] = body
        return await self._object_tool("measure", args)

    async def save(self, path: Path) -> dict[str, Any]:
        return await self._object_tool("save", {"path": str(path.resolve())})

    async def export_step(
        self, path: Path, *, ap242_edition: int = 2
    ) -> dict[str, Any]:
        return await self.call_command(
            "file.export_step",
            {"path": str(path.resolve()), "ap242_edition": ap242_edition},
        )

    async def export_stl(self, path: Path, quality: str = "finest") -> dict[str, Any]:
        if quality not in {"standard", "fine", "finest"}:
            raise ValueError(f"Unsupported SolidCraft mesh quality: {quality!r}")
        return await self._object_tool(
            "export",
            {
                "path": str(path.resolve()),
                "format": "stl",
                # Size-relative quality preserves small and large CAD features.
                "quality": quality,
            },
        )

    async def export_glb(
        self, path: Path, quality: str = "finest", *, hierarchy: bool = True
    ) -> dict[str, Any]:
        if quality not in {"standard", "fine", "finest"}:
            raise ValueError(f"Unsupported SolidCraft mesh quality: {quality!r}")
        return await self._object_tool(
            "export",
            {
                "path": str(path.resolve()),
                "format": "glb",
                "quality": quality,
                "hierarchy": hierarchy,
            },
        )

    async def insert_step(
        self, path: Path, name: str, matrix: list[float]
    ) -> dict[str, Any]:
        return await self.call_command(
            "file.insert_step",
            {"path": str(path.resolve()), "name": name, "matrix": matrix},
        )

    def _submit(self, coroutine: Coroutine[Any, Any, T]) -> T:
        loop = self._loop
        if loop is None:
            coroutine.close()
            raise RuntimeError("SolidCraft MCP session is not open")
        if threading.get_ident() == self._owner_thread:
            coroutine.close()
            raise RuntimeError(
                "Synchronous design methods must run in the project-script worker"
            )
        future = asyncio.run_coroutine_threadsafe(coroutine, loop)
        try:
            return future.result(timeout=self._timeout)
        except Exception:
            future.cancel()
            raise

    def _typed_command(
        self, command: str, params: dict[str, Any], extra: dict[str, Any]
    ) -> dict[str, Any]:
        cleaned = {k: _command_param_value(v) for k, v in params.items()}
        cleaned_extra = {k: _command_param_value(v) for k, v in extra.items()}
        merged = _sc_arguments(
            cleaned, cleaned_extra, _SC_COMMAND_NULLABLE.get(command, ())
        )
        return self._submit(self.call_command(command, merged))

    def call(self, command: str, **params: Any) -> dict[str, Any]:
        """Project-script compatibility facade over checked MCP call_command."""
        cleaned = {k: _command_param_value(v) for k, v in params.items()}
        return self._submit(self.call_command(command, cleaned))

    def batch(
        self,
        steps: list[dict[str, Any]],
        *,
        rollback: bool = True,
        dry_run: bool = False,
        expect: dict[str, Any] | None = None,
        report: bool = False,
    ) -> dict[str, Any]:
        """Execute a transactional batch of SolidCraft commands in one MCP round-trip."""
        args: dict[str, Any] = {
            "steps": _json_value(steps),
            "rollback": rollback,
            "dry_run": dry_run,
            "report": report,
        }
        if expect is not None:
            args["expect"] = _json_value(expect)
        payload = self._submit(self._object_tool("batch", args))
        self._record_warnings("batch", payload)
        return payload

    def run_script(
        self,
        script: str,
        *,
        dry_run: bool = False,
        steps: bool = False,
        rollback_on_read_error: bool = True,
    ) -> dict[str, Any]:
        """Execute a sandboxed TypeScript Code Mode script inside SolidCraft MCP."""
        args: dict[str, Any] = {
            "script": script,
            "dry_run": dry_run,
            "steps": steps,
            "rollback_on_read_error": rollback_on_read_error,
        }
        payload = self._submit(self._object_tool("run_script", args))
        self._record_warnings("run_script", payload)
        return payload

    def measure(
        self, summary: bool = False, *, body: str | None = None
    ) -> dict[str, Any]:
        """Measure bodies through MCP, supporting v0.78 summary and single-body filters."""
        return self._submit(self.measure_async(summary=summary, body=body))

    def body_topology(self, body: str | None = None) -> dict[str, Any]:
        """Inspect B-rep faces, normals, cylinders, and edges."""
        args: dict[str, Any] = {}
        if body is not None:
            args["body"] = body
        return self._submit(self._object_tool("body_topology", args))

    def inspect_design(self) -> dict[str, Any]:
        """Inspect timeline features, sketches, joints, parameters, and bodies."""
        return self._submit(self._object_tool("inspect_design", {}))

    def screenshot(
        self,
        path: str | Path | None = None,
        *,
        view: str | None = None,
        width: int | None = None,
        height: int | None = None,
    ) -> Any:
        """Capture a headless viewport screenshot."""
        args: dict[str, Any] = {}
        if path is not None:
            args["path"] = str(Path(path).resolve())
        if view is not None:
            args["view"] = view
        if width is not None:
            args["width"] = width
        if height is not None:
            args["height"] = height
        return self._submit(self._call_tool("screenshot", args))

    def checkpoint(self, name: str) -> dict[str, Any]:
        """Save a named rollback checkpoint in the active session."""
        return self._submit(self._object_tool("checkpoint", {"name": name}))

    def restore_checkpoint(self, name: str) -> dict[str, Any]:
        """Restore a previously saved named checkpoint."""
        return self._submit(self._object_tool("restore_checkpoint", {"name": name}))

    def check_parameters(self, cases: list[dict[str, Any]]) -> dict[str, Any]:
        """Test parameter sweep variants and roll back to the current design."""
        return self._submit(
            self._object_tool("check_parameters", {"cases": _json_value(cases)})
        )

    def find_commands(self, query: str, *, limit: int = 15) -> dict[str, Any]:
        """Search SolidCraft's command registry by keyword."""
        return self._submit(
            self._object_tool("find_commands", {"query": query, "limit": limit})
        )

    def describe_command(self, command: str) -> dict[str, Any]:
        """Return the JSON schema for a SolidCraft command."""
        return self._submit(
            self._object_tool("describe_command", {"id": command})
        )

    def mark(self) -> dict[str, dict[str, Any]]:
        """Snapshot current bodies as the baseline for subsequent changes() diffs."""
        self._mark = _body_snapshot(self.measure())
        return dict(self._mark)

    def changes(self, since: dict[str, dict[str, Any]] | None = None) -> str:
        """Return a compact +/-/~ summary of body changes since mark() or session start."""
        baseline = since if since is not None else self._mark
        current = _body_snapshot(self.measure())
        return _format_changes(baseline, current)

    def assert_closed(self) -> dict[str, Any]:
        """Assert that at least one body exists and all bodies are closed positive solids."""
        measurement = self.measure()
        bodies = measurement.get("bodies")
        if not isinstance(bodies, list) or not bodies:
            raise AssertionError("SolidCraft design contains no bodies")
        for body in bodies:
            if not isinstance(body, dict) or body.get("closed") is not True:
                name = body.get("name") if isinstance(body, dict) else None
                raise AssertionError(f"SolidCraft body {name!r} is not closed")
        total = measurement.get("total")
        if isinstance(total, dict) and total.get("open_bodies_skipped", 0):
            raise AssertionError("SolidCraft measurement skipped open bodies")
        return measurement

    def assert_volume(
        self,
        expected_mm3: float,
        *,
        body: str | None = None,
        rel_tol: float = 0.01,
    ) -> float:
        """Assert that measured volume matches an analytic estimate within rel_tol."""
        if expected_mm3 <= 0 or not math.isfinite(expected_mm3):
            raise ValueError("expected_mm3 must be a positive finite number")
        measurement = self.measure(body=body)
        if body is not None:
            bodies = measurement.get("bodies") or []
            matched = [b for b in bodies if isinstance(b, dict) and b.get("name") == body]
            if not matched:
                raise AssertionError(f"Body {body!r} not found in SolidCraft measurement")
            actual = float(matched[0]["volume_mm3"])
        else:
            actual = float(measurement["total"]["volume_mm3"])
        rel_err = abs(actual - expected_mm3) / expected_mm3
        if rel_err > rel_tol:
            label = f"body {body!r}" if body is not None else "total design"
            raise AssertionError(
                f"Volume mismatch for {label}: measured {actual:.4f} mm^3 vs "
                f"expected {expected_mm3:.4f} mm^3 (rel_err={rel_err:.4%} > {rel_tol:.4%})"
            )
        return actual


async def _save_and_export(design: SolidCraftMcpSession, step_path: Path) -> Path:
    design_path = step_path.with_suffix(".sc")
    await design.save(design_path)
    await design.export_step(step_path)
    if not design_path.is_file() or not step_path.is_file():
        raise RuntimeError(
            "SolidCraft did not create both native design and STEP outputs"
        )
    header = step_path.read_text(encoding="utf-8", errors="replace")[:16384]
    if "AP242_MANAGED_MODEL_BASED_3D_ENGINEERING" not in header:
        raise RuntimeError("SolidCraft STEP output does not declare AP242")
    return design_path


def _geometry_from_snapshot(
    snapshot_path: Path, measure: dict[str, Any], length_unit: str
) -> dict[str, Any]:
    """Read the snapshot format produced by earlier eng-bench runs."""
    data = json.loads(snapshot_path.read_text(encoding="utf-8"))
    if data.get("schema") != 1 or data.get("unit") != "mm":
        raise RuntimeError("Unsupported SolidCraft snapshot schema or unit")
    if data.get("failures"):
        raise RuntimeError(f"SolidCraft snapshot reported failures: {data['failures']}")
    bodies = data.get("bodies")
    if not isinstance(bodies, list) or not bodies:
        raise RuntimeError("SolidCraft snapshot contains no bodies")
    length_factor = float(ureg.Quantity(1, "mm").to(length_unit).magnitude)
    volume_factor = float(ureg.Quantity(1, "mm**3").to(f"{length_unit}**3").magnitude)
    vertices: list[list[float]] = []
    triangles: list[list[int]] = []
    for body in bodies:
        if body.get("closed") is not True:
            raise RuntimeError(f"SolidCraft body {body.get('name')!r} is not closed")
        positions = body.get("positions")
        faces = body.get("faces")
        if not isinstance(positions, list) or not isinstance(faces, list):
            raise RuntimeError("SolidCraft snapshot body has no triangle mesh")
        offset = len(vertices)
        for position in positions:
            if not isinstance(position, list) or len(position) != 3:
                raise RuntimeError("SolidCraft snapshot contains an invalid position")
            point = [float(component) * length_factor for component in position]
            if not all(math.isfinite(component) for component in point):
                raise RuntimeError("SolidCraft snapshot contains a non-finite position")
            vertices.append(point)
        for face in faces:
            for triangle in face.get("triangles", []):
                if not isinstance(triangle, list) or len(triangle) != 3:
                    raise RuntimeError(
                        "SolidCraft snapshot contains an invalid triangle"
                    )
                indices = [int(index) for index in triangle]
                if any(index < 0 or index >= len(positions) for index in indices):
                    raise RuntimeError(
                        "SolidCraft snapshot triangle index is out of range"
                    )
                triangles.append([index + offset for index in indices])
    return _geometry_result(vertices, triangles, measure, length_unit, volume_factor)


def _stl_triangles(path: Path) -> list[list[list[float]]]:
    """Read either binary or ASCII STL without adding a mesh dependency."""
    data = path.read_bytes()
    if len(data) >= 84:
        count = struct.unpack_from("<I", data, 80)[0]
        if count > 0 and 84 + count * 50 == len(data):
            triangles: list[list[list[float]]] = []
            for index in range(count):
                values = struct.unpack_from("<12fH", data, 84 + index * 50)
                triangles.append(
                    [list(values[3:6]), list(values[6:9]), list(values[9:12])]
                )
            return triangles
    try:
        text = data.decode("ascii")
    except UnicodeDecodeError as exc:
        raise RuntimeError(
            "SolidCraft STL export is not valid binary or ASCII STL"
        ) from exc
    triangles = []
    current: list[list[float]] = []
    for line in text.splitlines():
        parts = line.strip().split()
        if not parts or parts[0] != "vertex":
            continue
        if len(parts) != 4:
            raise RuntimeError("SolidCraft STL export contains an invalid vertex")
        try:
            current.append([float(component) for component in parts[1:]])
        except ValueError as exc:
            raise RuntimeError(
                "SolidCraft STL export contains an invalid vertex"
            ) from exc
        if len(current) == 3:
            triangles.append(current)
            current = []
    if current:
        raise RuntimeError("SolidCraft STL export ends with an incomplete triangle")
    return triangles


def _geometry_result(
    vertices: list[list[float]],
    triangles: list[list[int]],
    measure: dict[str, Any],
    length_unit: str,
    volume_factor: float,
    normals: list[list[float]] | None = None,
) -> dict[str, Any]:
    if not vertices or not triangles:
        raise RuntimeError("SolidCraft mesh export contains an empty triangle mesh")
    try:
        volume_mm3 = float(measure["total"]["volume_mm3"])
    except (KeyError, TypeError, ValueError) as exc:
        raise RuntimeError("SolidCraft measurement has no total volume") from exc
    if not math.isfinite(volume_mm3) or volume_mm3 <= 0:
        raise RuntimeError("SolidCraft measurement has no positive finite volume")
    bounds_min = [min(point[axis] for point in vertices) for axis in range(3)]
    bounds_max = [max(point[axis] for point in vertices) for axis in range(3)]
    result: dict[str, Any] = {
        "length_unit": length_unit,
        "vertices": vertices,
        "triangles": triangles,
        "volume": volume_mm3 * volume_factor,
        "volume_unit": f"{length_unit}**3",
        "bounds": {"min": bounds_min, "max": bounds_max},
    }
    if normals is not None and len(normals) == len(vertices):
        result["normals"] = normals
    return result


def _read_glb_accessor(
    doc: dict[str, Any], binary: bytes, accessor_index: int
) -> list[Any]:
    accessor = doc["accessors"][accessor_index]
    view = doc["bufferViews"][accessor["bufferView"]]
    comp_type = int(accessor["componentType"])
    count = int(accessor["count"])
    acc_type = str(accessor["type"])
    fmt_map = {5121: ("B", 1), 5123: ("H", 2), 5125: ("I", 4), 5126: ("f", 4)}
    num_map = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}
    if comp_type not in fmt_map or acc_type not in num_map:
        raise RuntimeError(f"Unsupported GLB accessor format: {comp_type}/{acc_type}")
    fmt_char, comp_size = fmt_map[comp_type]
    num_comps = num_map[acc_type]
    base_offset = int(view.get("byteOffset", 0)) + int(accessor.get("byteOffset", 0))
    stride = int(view.get("byteStride") or (comp_size * num_comps))
    unpacker = struct.Struct("<" + fmt_char * num_comps)
    values: list[Any] = []
    for idx in range(count):
        offset = base_offset + idx * stride
        item = unpacker.unpack_from(binary, offset)
        values.append(item[0] if num_comps == 1 else list(item))
    return values


def _geometry_from_glb(
    glb_path: Path, measure: dict[str, Any], length_unit: str
) -> dict[str, Any]:
    """Read exact B-Rep vertices and surface normals from a SolidCraft GLB export."""
    bodies = measure.get("bodies")
    if not isinstance(bodies, list) or not bodies:
        raise RuntimeError("SolidCraft measurement contains no bodies")
    for body in bodies:
        if not isinstance(body, dict) or body.get("closed") is not True:
            name = body.get("name") if isinstance(body, dict) else None
            raise RuntimeError(f"SolidCraft body {name!r} is not closed")
    total = measure.get("total")
    if isinstance(total, dict) and total.get("open_bodies_skipped", 0):
        raise RuntimeError("SolidCraft measurement skipped open bodies")
    raw = glb_path.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise RuntimeError("SolidCraft GLB export is not a valid binary glTF file")
    json_len, json_type = struct.unpack_from("<II", raw, 12)
    if json_type != 0x4E4F534A:
        raise RuntimeError("SolidCraft GLB export is missing its JSON chunk")
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_offset = 20 + json_len
    if bin_offset + 8 > len(raw):
        raise RuntimeError("SolidCraft GLB export is missing its BIN chunk")
    bin_len, bin_type = struct.unpack_from("<II", raw, bin_offset)
    if bin_type != 0x004E4942:
        raise RuntimeError("SolidCraft GLB export has an invalid BIN chunk")
    binary = raw[bin_offset + 8 : bin_offset + 8 + bin_len]

    length_factor = float(ureg.Quantity(1, "mm").to(length_unit).magnitude)
    volume_factor = float(ureg.Quantity(1, "mm**3").to(f"{length_unit}**3").magnitude)
    vertices: list[list[float]] = []
    normals: list[list[float]] = []
    triangles: list[list[int]] = []
    all_have_normals = True

    for mesh in doc.get("meshes", []):
        for primitive in mesh.get("primitives", []):
            attrs = primitive.get("attributes", {})
            if "POSITION" not in attrs:
                continue
            pos_list = _read_glb_accessor(doc, binary, int(attrs["POSITION"]))
            norm_list = (
                _read_glb_accessor(doc, binary, int(attrs["NORMAL"]))
                if "NORMAL" in attrs
                else None
            )
            if norm_list is None or len(norm_list) != len(pos_list):
                all_have_normals = False
            offset = len(vertices)
            for pos in pos_list:
                point = [float(component) * length_factor for component in pos]
                if not all(math.isfinite(component) for component in point):
                    raise RuntimeError(
                        "SolidCraft GLB export contains a non-finite position"
                    )
                vertices.append(point)
            if norm_list is not None and len(norm_list) == len(pos_list):
                for norm in norm_list:
                    vec = [float(component) for component in norm]
                    nlen = math.sqrt(
                        vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2]
                    )
                    if nlen > 0 and all(math.isfinite(component) for component in vec):
                        normals.append([vec[0] / nlen, vec[1] / nlen, vec[2] / nlen])
                    else:
                        normals.append([0.0, 0.0, 1.0])
            if "indices" in primitive:
                indices = _read_glb_accessor(doc, binary, int(primitive["indices"]))
            else:
                indices = list(range(len(pos_list)))
            if len(indices) % 3 != 0:
                raise RuntimeError(
                    "SolidCraft GLB primitive index count is not a multiple of 3"
                )
            for idx in range(0, len(indices), 3):
                triangles.append(
                    [
                        int(indices[idx]) + offset,
                        int(indices[idx + 1]) + offset,
                        int(indices[idx + 2]) + offset,
                    ]
                )
    return _geometry_result(
        vertices,
        triangles,
        measure,
        length_unit,
        volume_factor,
        normals=normals if all_have_normals and len(normals) == len(vertices) else None,
    )


def _geometry_from_stl(
    stl_path: Path, measure: dict[str, Any], length_unit: str
) -> dict[str, Any]:
    bodies = measure.get("bodies")
    if not isinstance(bodies, list) or not bodies:
        raise RuntimeError("SolidCraft measurement contains no bodies")
    for body in bodies:
        if not isinstance(body, dict) or body.get("closed") is not True:
            name = body.get("name") if isinstance(body, dict) else None
            raise RuntimeError(f"SolidCraft body {name!r} is not closed")
    total = measure.get("total")
    if isinstance(total, dict) and total.get("open_bodies_skipped", 0):
        raise RuntimeError("SolidCraft measurement skipped open bodies")
    length_factor = float(ureg.Quantity(1, "mm").to(length_unit).magnitude)
    volume_factor = float(ureg.Quantity(1, "mm**3").to(f"{length_unit}**3").magnitude)
    vertices: list[list[float]] = []
    triangles: list[list[int]] = []
    indices: dict[tuple[float, float, float], int] = {}
    for triangle in _stl_triangles(stl_path):
        row: list[int] = []
        for position in triangle:
            if len(position) != 3:
                raise RuntimeError("SolidCraft STL export contains an invalid position")
            point = [float(component) * length_factor for component in position]
            if not all(math.isfinite(component) for component in point):
                raise RuntimeError(
                    "SolidCraft STL export contains a non-finite position"
                )
            key = (point[0], point[1], point[2])
            index = indices.get(key)
            if index is None:
                index = len(vertices)
                indices[key] = index
                vertices.append(point)
            row.append(index)
        triangles.append(row)
    return _geometry_result(vertices, triangles, measure, length_unit, volume_factor)


async def _build_async(request: dict[str, Any]) -> dict[str, Any]:
    node_id = str(request.get("node_id", "SolidCraft build"))
    script = Path(request["script"])
    entrypoint = str(request["entrypoint"])
    step_path = Path(request["step_path"])
    mesh_path = Path(request["mesh_path"])
    step_path.parent.mkdir(parents=True, exist_ok=True)
    mesh_path.parent.mkdir(parents=True, exist_ok=True)
    function = _load_entrypoint(script, entrypoint, node_id=node_id)
    parameters = _decode_parameters(request.get("parameters", {}))
    timeout = float(request.get("timeout_seconds", 120))
    allowed_paths = [
        Path.cwd(),
        script.resolve().parent,
        step_path.parent,
        mesh_path.parent,
    ]
    async with SolidCraftMcpSession(allowed_paths, timeout) as design:
        await design.new_design(node_id)
        try:
            await asyncio.to_thread(
                _run_user_entrypoint,
                function,
                parameters,
                design,
                dict(request.get("args", {})),
            )
        except Exception as exc:
            raise RuntimeError(
                f"SolidCraft build failed for node {node_id!r} "
                f"({script}:{entrypoint}): {type(exc).__name__}: {exc}"
            ) from exc
        measure = await design.measure_async()
        if not measure.get("bodies"):
            raise RuntimeError(
                f"SolidCraft project entrypoint {script}:{entrypoint} for node {node_id!r} created no bodies"
            )
        design_path = await _save_and_export(design, step_path)
        quality = str(request.get("mesh_quality", "finest"))
        length_unit = request.get("length_unit", "mm")
        glb_path = step_path.with_suffix(".glb")
        stl_path = step_path.with_suffix(".stl")
        geometry: dict[str, Any] | None = None
        try:
            await design.export_glb(glb_path, quality=quality)
            if glb_path.is_file():
                geometry = _geometry_from_glb(glb_path, measure, length_unit)
        except Exception:
            geometry = None
        if geometry is None:
            await design.export_stl(stl_path, quality=quality)
            if not stl_path.is_file():
                raise RuntimeError(
                    "SolidCraft MCP STL export did not create its output"
                )
            geometry = _geometry_from_stl(stl_path, measure, length_unit)
        mesh_path.write_text(json.dumps(geometry, indent=2) + "\n", encoding="utf-8")
        return {
            "ok": True,
            "operation": "build",
            "step_path": str(step_path),
            "design_path": str(design_path),
            "glb_path": str(glb_path) if glb_path.is_file() else None,
            "stl_path": str(stl_path) if stl_path.is_file() else None,
            "solidcraft_version": design.server_version,
            "solidcraft_mcp_protocol": design.protocol_version,
            "warnings": list(design.warnings),
        }


def _build(request: dict[str, Any]) -> dict[str, Any]:
    return asyncio.run(_build_async(request))


def _length_mm(value: Any, default_unit: str) -> float:
    if isinstance(value, dict) and set(value) == {"value", "unit"}:
        return float(ureg.Quantity(value["value"], value["unit"]).to("mm").magnitude)
    return float(ureg.Quantity(float(value), default_unit).to("mm").magnitude)


def _placement_matrix(transform: dict[str, Any], length_unit: str) -> list[float]:
    translation = transform.get("translation") or {}
    if isinstance(translation, dict):
        offset = [_length_mm(translation.get(axis, 0), length_unit) for axis in "xyz"]
    else:
        offset = [_length_mm(component, length_unit) for component in translation]
    rotation = transform.get("rotation") or {}
    axis = rotation.get("axis") or transform.get("axis") or [0, 0, 1]
    if isinstance(axis, dict):
        axis = [axis.get(component, 0) for component in "xyz"]
    axis_length = math.sqrt(sum(float(component) ** 2 for component in axis))
    if axis_length == 0:
        raise ValueError("SolidCraft assembly rotation axis must be non-zero")
    x, y, z = [float(component) / axis_length for component in axis]
    angle_value = rotation.get("angle", transform.get("angle", 0))
    if isinstance(angle_value, dict):
        angle_deg = float(
            ureg.Quantity(angle_value["value"], angle_value.get("unit", "deg"))
            .to("deg")
            .magnitude
        )
    else:
        angle_deg = float(angle_value)
    angle = math.radians(angle_deg)
    cosine = math.cos(angle)
    sine = math.sin(angle)
    complement = 1 - cosine
    rotation = [
        [
            complement * x * x + cosine,
            complement * x * y - sine * z,
            complement * x * z + sine * y,
        ],
        [
            complement * x * y + sine * z,
            complement * y * y + cosine,
            complement * y * z - sine * x,
        ],
        [
            complement * x * z - sine * y,
            complement * y * z + sine * x,
            complement * z * z + cosine,
        ],
    ]
    matrix = []
    for row, distance in zip(rotation, offset, strict=True):
        matrix.extend([*row, distance])
    return matrix


async def _assemble_async(request: dict[str, Any]) -> dict[str, Any]:
    children = request.get("children", [])
    if not children:
        raise RuntimeError("SolidCraft assembly has no child STEP artifacts")
    step_path = Path(request["step_path"])
    step_path.parent.mkdir(parents=True, exist_ok=True)
    timeout = float(request.get("timeout_seconds", 120))
    allowed_paths = [Path.cwd(), step_path.parent]
    allowed_paths.extend(Path(child["step_path"]).parent for child in children)
    pending_error: Exception | None = None
    result: dict[str, Any] | None = None
    async with SolidCraftMcpSession(allowed_paths, timeout) as design:
        await design.new_design(str(request.get("node_id", "SolidCraft assembly")))
        for child in children:
            child_id = str(child["node_id"])
            transform = child.get("transform") or {}
            scale = transform.get("scale", 1)
            if scale != 1:
                pending_error = ValueError(
                    f"Child {child_id!r}: SolidCraft assembly currently requires scale=1; "
                    "apply scale in the generative source"
                )
                break
            try:
                matrix = _placement_matrix(transform, child.get("length_unit", "mm"))
            except Exception as exc:
                pending_error = ValueError(
                    f"Invalid transform for child {child_id!r}: {exc}"
                )
                break
            child_step = Path(child["step_path"])
            imported = await design.insert_step(
                child_step,
                child_id,
                matrix,
            )
            imported_bodies = imported.get("created_bodies") or imported.get("bodies")
            if not imported_bodies:
                pending_error = RuntimeError(
                    f"SolidCraft imported no bodies for child {child['node_id']!r} ({child_step})"
                )
                break
            if imported.get("warnings"):
                pending_error = RuntimeError(
                    f"SolidCraft import warnings for {child['node_id']!r} ({child_step}): {imported['warnings']}"
                )
                break
        if pending_error is None:
            measure = await design.measure_async()
            if not measure.get("bodies"):
                pending_error = RuntimeError(
                    "SolidCraft assembly contains no imported bodies"
                )
            else:
                design_path = await _save_and_export(design, step_path)
                result = {
                    "ok": True,
                    "operation": "assemble",
                    "step_path": str(step_path),
                    "design_path": str(design_path),
                    "solidcraft_version": design.server_version,
                    "solidcraft_mcp_protocol": design.protocol_version,
                }
    if pending_error is not None:
        raise pending_error
    assert result is not None
    return result


def _assemble(request: dict[str, Any]) -> dict[str, Any]:
    return asyncio.run(_assemble_async(request))


def _resolve_confined_output(project_dir: Path, raw_path: str) -> Path:
    candidate = Path(raw_path).expanduser()
    resolved = candidate.resolve() if candidate.is_absolute() else (project_dir / candidate).resolve()
    try:
        resolved.relative_to(project_dir)
    except ValueError as exc:
        raise ValueError(
            f"Output path must stay inside project root {project_dir}: {resolved}"
        ) from exc
    resolved.parent.mkdir(parents=True, exist_ok=True)
    return resolved


async def _run_python_async(request: dict[str, Any]) -> dict[str, Any]:
    project_dir = Path(str(request["project_dir"])).expanduser().resolve()
    if not project_dir.is_dir():
        raise ValueError(f"project_dir is not an existing directory: {project_dir}")
    code = request.get("code")
    script_path = request.get("script_path")
    if bool(code) == bool(script_path):
        raise ValueError("Provide exactly one of 'code' or 'script_path'")
    timeout = float(request.get("timeout", 120.0))
    design_name = str(request.get("design_name") or "interactive")
    parameters = _decode_parameters(dict(request.get("parameters") or {}))
    strict_names = bool(request.get("strict_names", True))
    fail_on_boolean_retry = bool(request.get("fail_on_boolean_retry", False))

    async with SolidCraftMcpSession(
        [project_dir],
        timeout,
        cwd=project_dir,
        probe_contracts=False,
        strict_names=strict_names,
        fail_on_boolean_retry=fail_on_boolean_retry,
    ) as design:
        await design.new_design(design_name)

        def _exec_worker() -> dict[str, Any]:
            stdout_buf = io.StringIO()
            with contextlib.redirect_stdout(stdout_buf):
                if isinstance(code, str) and code:
                    from eng_core import cad_helpers as _cad_helpers

                    ns: dict[str, Any] = {
                        "__name__": "__solidcraft_script__",
                        "design": design,
                        "parameters": parameters,
                        "project_dir": project_dir,
                        "helpers": _cad_helpers,
                    }
                    exec(compile(code, "<solidcraft_python>", "exec"), ns)
                else:
                    resolved = _resolve_confined_output(project_dir, str(script_path))
                    entrypoint = str(request.get("entrypoint") or "build")
                    fn = _load_entrypoint(resolved, entrypoint)
                    _run_user_entrypoint(fn, parameters, design, {})
            return {
                "stdout": stdout_buf.getvalue(),
                "changes": design.changes(),
            }

        exec_result = await asyncio.to_thread(_exec_worker)
        measure = await design.measure_async(summary=True)

        preview_glb_path: str | None = None
        if request.get("export_preview"):
            preview_target = _resolve_confined_output(
                project_dir,
                str(request.get("preview_path") or ".engbench_preview/live_preview.glb"),
            )
            await design.export_glb(
                preview_target, quality=str(request.get("preview_quality") or "fine")
            )
            preview_glb_path = str(preview_target)

        step_out: str | None = None
        if request.get("export_step_path"):
            step_target = _resolve_confined_output(project_dir, str(request["export_step_path"]))
            await design.export_step(step_target)
            step_out = str(step_target)

        design_out: str | None = None
        if request.get("save_design_path"):
            design_target = _resolve_confined_output(project_dir, str(request["save_design_path"]))
            await design.save(design_target)
            design_out = str(design_target)

        views: list[dict[str, str]] = []
        if request.get("capture_views"):
            for view_name in ("isometric", "front", "top"):
                view_target = _resolve_confined_output(
                    project_dir, f".engbench_preview/view_{view_name}.png"
                )
                try:
                    await design._call_tool(
                        "screenshot",
                        {
                            "path": str(view_target),
                            "view": view_name,
                            "width": 1024,
                            "height": 768,
                        },
                    )
                    if view_target.is_file():
                        views.append({"view": view_name, "path": str(view_target)})
                except Exception:
                    pass

        return {
            "ok": True,
            "operation": "run_python",
            "project_path": str(project_dir),
            "stdout": exec_result["stdout"],
            "changes": exec_result["changes"],
            "measure": measure,
            "warnings": list(design.warnings),
            "preview_glb_path": preview_glb_path,
            "step_path": step_out,
            "design_path": design_out,
            "views": views,
            "solidcraft_version": design.server_version,
            "solidcraft_mcp_protocol": design.protocol_version,
        }


def _run_python(request: dict[str, Any]) -> dict[str, Any]:
    return asyncio.run(_run_python_async(request))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True, type=Path)
    args = parser.parse_args()
    try:
        request = json.loads(args.request.read_text(encoding="utf-8"))
        operation = request.get("operation")
        if operation == "build":
            result = _build(request)
        elif operation == "assemble":
            result = _assemble(request)
        elif operation == "run_python":
            result = _run_python(request)
        else:
            raise ValueError(f"Unknown SolidCraft runner operation: {operation!r}")
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        print(
            f"SolidCraft runner error ({type(exc).__name__}): {exc}",
            file=sys.stderr,
        )
        return 1
    print(json.dumps(_json_value(result)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
