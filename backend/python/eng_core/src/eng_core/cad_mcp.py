"""Project-scoped persistent sessions for generic CAD MCP bridges."""

from __future__ import annotations

import asyncio
import atexit
import contextlib
import io
import math
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future
from concurrent.futures import TimeoutError as FutureTimeoutError
from dataclasses import dataclass, field
from pathlib import Path
from types import TracebackType
from typing import Any, Protocol

from .adapters.solidcraft_runner import (
    SolidCraftMcpSession,
    SolidCraftMcpTransportError,
    _decode_parameters,
    _load_entrypoint,
    _run_user_entrypoint,
)

DEFAULT_CAD_MCP_TIMEOUT = 120.0
DEFAULT_CAD_MCP_IDLE_TIMEOUT = 300.0


class CadMcpSessionProtocol(Protocol):
    """The generic portion of a persistent CAD MCP session."""

    server_version: str
    protocol_version: str

    async def __aenter__(self) -> CadMcpSessionProtocol: ...

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None: ...

    async def list_tools(self) -> list[dict[str, Any]]: ...

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> Any: ...


CadMcpSessionFactory = Callable[[Path, float], CadMcpSessionProtocol]


def canonical_cad_project(project_dir: str | Path) -> Path:
    """Return an existing real project directory, rejecting a final symlink."""
    candidate = Path(project_dir).expanduser()
    if candidate.is_symlink():
        raise ValueError(f"CAD MCP project root must not be a symlink: {candidate}")
    try:
        resolved = candidate.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise ValueError(
            f"CAD MCP project root is not an existing directory: {candidate}"
        ) from exc
    if not resolved.is_dir():
        raise ValueError(f"CAD MCP project root is not a directory: {resolved}")
    return resolved


def _default_session_factory(project: Path, timeout: float) -> CadMcpSessionProtocol:
    return SolidCraftMcpSession(
        [project],
        timeout,
        cwd=project,
        probe_contracts=False,
    )


@dataclass
class _Request:
    operation: str
    reply: Future[Any]
    tool_name: str = ""
    arguments: dict[str, Any] = field(default_factory=dict)


class _SessionClosed(RuntimeError):
    pass


class _SessionTimeout(RuntimeError):
    pass


class _PooledSession:
    """Own one session event loop and keep enter/exit in the same async task."""

    def __init__(
        self, project: Path, session: CadMcpSessionProtocol, timeout: float
    ) -> None:
        self.project = project
        self._session = session
        self._timeout = timeout
        # Calls are serialized separately from state transitions so close and
        # idle inspection never wait on a Future while holding the state lock.
        self._call_lock = threading.Lock()
        self._lock = threading.Lock()
        self._ready: Future[None] = Future()
        self._close_reply: Future[Any] | None = None
        self._close_submitted = False
        self._active_reply: Future[Any] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._queue: asyncio.Queue[_Request] | None = None
        self._closed = False
        self._error: BaseException | None = None
        self._worker_failed = False
        self._in_flight = 0
        self._last_used = time.monotonic()
        self._thread = threading.Thread(
            target=self._thread_main,
            name=f"eng-cad-mcp-{project.name}",
            daemon=True,
        )

    @property
    def server_version(self) -> str:
        return self._session.server_version

    @property
    def protocol_version(self) -> str:
        return self._session.protocol_version

    @property
    def idle_for(self) -> float:
        with self._lock:
            if self._in_flight:
                return 0.0
            return time.monotonic() - self._last_used

    def start(self) -> None:
        self._thread.start()
        try:
            self._ready.result(timeout=self._timeout)
        except FutureTimeoutError as exc:
            try:
                self.close()
            except Exception:
                pass
            raise RuntimeError(
                f"CAD MCP session startup exceeded {self._timeout}s for {self.project}"
            ) from exc
        except Exception as exc:
            try:
                self.close()
            except Exception:
                pass
            raise RuntimeError(
                f"Could not open CAD MCP session for {self.project}: {exc}"
            ) from exc

    async def _run(self) -> None:
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[_Request] = asyncio.Queue()
        with self._lock:
            self._loop = loop
            self._queue = queue
            closed = self._closed
        if closed:
            return

        await asyncio.wait_for(self._session.__aenter__(), timeout=self._timeout)
        try:
            self._ready.set_result(None)
            while True:
                request = await queue.get()
                if request.operation == "close":
                    return
                if request.reply.cancelled():
                    continue
                self._active_reply = request.reply
                try:
                    result: Any
                    if request.operation == "list_tools":
                        result = await asyncio.wait_for(
                            self._session.list_tools(), timeout=self._timeout
                        )
                    elif request.operation == "call_tool":
                        result = await asyncio.wait_for(
                            self._session.call_tool(
                                request.tool_name, request.arguments
                            ),
                            timeout=self._timeout,
                        )
                    elif request.operation == "export_preview":
                        result = await asyncio.wait_for(
                            self._export_preview(request.arguments),
                            timeout=self._timeout,
                        )
                    elif request.operation == "run_python":
                        result = await asyncio.wait_for(
                            self._run_python(request.arguments),
                            timeout=self._timeout,
                        )
                    else:
                        raise RuntimeError(
                            f"Unknown CAD MCP pool operation: {request.operation}"
                        )
                except TimeoutError:
                    if not request.reply.done():
                        target = (
                            f"{request.operation} ({request.tool_name})"
                            if request.tool_name
                            else request.operation
                        )
                        request.reply.set_exception(
                            _SessionTimeout(
                                f"CAD MCP {target} exceeded {self._timeout}s"
                            )
                        )
                except Exception as exc:
                    if not request.reply.done():
                        request.reply.set_exception(exc)
                else:
                    if not request.reply.done():
                        request.reply.set_result(result)
                finally:
                    self._active_reply = None
        finally:
            await asyncio.wait_for(
                self._session.__aexit__(None, None, None), timeout=self._timeout
            )

    async def _export_preview(self, arguments: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(self._session, SolidCraftMcpSession):
            raise RuntimeError("export_preview requires a SolidCraftMcpSession")
        quality = str(arguments.get("quality", "fine"))
        raw_output = arguments.get("output_path")
        if raw_output:
            target = Path(str(raw_output)).expanduser()
            if not target.is_absolute():
                target = (self.project / target).resolve()
            else:
                target = target.resolve()
        else:
            target = (self.project / ".engbench_preview" / "live_preview.glb").resolve()
        try:
            target.relative_to(self.project)
        except ValueError as exc:
            raise ValueError(
                f"Preview output_path must stay inside project root {self.project}: {target}"
            ) from exc
        target.parent.mkdir(parents=True, exist_ok=True)
        await self._session.export_glb(target, quality=quality)
        measure = await self._session.measure_async(summary=True)
        return {
            "glb_path": str(target),
            "quality": quality,
            "measure": measure,
            "warnings": list(self._session.warnings),
        }

    async def _run_python(self, arguments: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(self._session, SolidCraftMcpSession):
            raise RuntimeError("run_python requires a SolidCraftMcpSession")
        code = arguments.get("code")
        script_path = arguments.get("script_path")
        if bool(code) == bool(script_path):
            raise ValueError("Provide exactly one of 'code' or 'script_path'")
        if arguments.get("reset_design"):
            design_name = str(arguments.get("design_name") or "interactive")
            await self._session.new_design(design_name)

        parameters = _decode_parameters(dict(arguments.get("parameters") or {}))
        session = self._session

        def _exec_worker() -> dict[str, Any]:
            baseline = session.mark() if not arguments.get("reset_design") else {}
            stdout_buf = io.StringIO()
            with contextlib.redirect_stdout(stdout_buf):
                if isinstance(code, str) and code:
                    from . import cad_helpers as _cad_helpers

                    ns: dict[str, Any] = {
                        "__name__": "__solidcraft_interactive__",
                        "design": session,
                        "parameters": parameters,
                        "project_dir": self.project,
                        "helpers": _cad_helpers,
                    }
                    exec(compile(code, "<solidcraft_python>", "exec"), ns)
                else:
                    raw_script = Path(str(script_path)).expanduser()
                    resolved = (
                        raw_script.resolve()
                        if raw_script.is_absolute()
                        else (self.project / raw_script).resolve()
                    )
                    try:
                        resolved.relative_to(self.project)
                    except ValueError as exc:
                        raise ValueError(
                            f"script_path must stay inside project root {self.project}: {resolved}"
                        ) from exc
                    entrypoint = str(arguments.get("entrypoint") or "build")
                    fn = _load_entrypoint(resolved, entrypoint)
                    _run_user_entrypoint(fn, parameters, session, {})
            changes_text = session.changes(since=baseline)
            return {
                "stdout": stdout_buf.getvalue(),
                "changes": changes_text,
            }

        exec_result = await asyncio.to_thread(_exec_worker)
        measure = await self._session.measure_async(summary=True)
        preview_glb_path: str | None = None
        if arguments.get("export_preview"):
            preview = await self._export_preview(
                {
                    "output_path": arguments.get("preview_path"),
                    "quality": arguments.get("preview_quality", "fine"),
                }
            )
            preview_glb_path = preview["glb_path"]
        return {
            "stdout": exec_result["stdout"],
            "changes": exec_result["changes"],
            "measure": measure,
            "warnings": list(self._session.warnings),
            "preview_glb_path": preview_glb_path,
        }

    def _thread_main(self) -> None:
        try:
            asyncio.run(self._run())
        except BaseException as exc:
            with self._lock:
                self._error = exc
                self._worker_failed = True
            self._fail_pending(exc)
        else:
            with self._lock:
                close_reply = self._close_reply
            if close_reply is not None and not close_reply.done():
                close_reply.set_result(None)
            self._fail_pending(RuntimeError("CAD MCP session is closed"))

    def _fail_pending(self, error: BaseException) -> None:
        with self._lock:
            replies = (self._ready, self._close_reply, self._active_reply)
        for reply in replies:
            if reply is not None and not reply.done():
                reply.set_exception(error)
        queue = self._queue
        if queue is not None:
            while True:
                try:
                    request = queue.get_nowait()
                except asyncio.QueueEmpty:
                    break
                if not request.reply.done():
                    request.reply.set_exception(error)

    def _failure_locked(self, exc: Exception) -> bool:
        return (
            isinstance(exc, (OSError, SolidCraftMcpTransportError, _SessionTimeout))
            or self._error is not None
            or not self._thread.is_alive()
        )

    def should_evict(self, exc: Exception) -> bool:
        with self._lock:
            return self._failure_locked(exc)

    def execute(
        self,
        operation: str,
        tool_name: str = "",
        arguments: dict[str, Any] | None = None,
    ) -> Any:
        with self._call_lock:
            with self._lock:
                if self._closed:
                    raise _SessionClosed("CAD MCP session is closed")
                if self._error is not None:
                    raise RuntimeError(
                        f"CAD MCP session is unavailable: {self._error}"
                    ) from self._error
                loop = self._loop
                queue = self._queue
                if loop is None or queue is None or not self._thread.is_alive():
                    error = RuntimeError("CAD MCP session process is not running")
                    self._error = error
                    raise error
                reply: Future[Any] = Future()
                request = _Request(
                    operation=operation,
                    reply=reply,
                    tool_name=tool_name,
                    arguments=dict(arguments or {}),
                )
                self._in_flight += 1
                self._last_used = time.monotonic()
                try:
                    loop.call_soon_threadsafe(queue.put_nowait, request)
                except RuntimeError as exc:
                    self._in_flight -= 1
                    error = RuntimeError("CAD MCP session event loop is closed")
                    self._error = error
                    raise error from exc

            try:
                result = reply.result(timeout=self._timeout)
            except FutureTimeoutError as exc:
                target = f"{operation} ({tool_name})" if tool_name else operation
                error = _SessionTimeout(f"CAD MCP {target} exceeded {self._timeout}s")
                with self._lock:
                    self._error = error
                reply.cancel()
                raise error from exc
            except Exception as exc:
                with self._lock:
                    if self._failure_locked(exc):
                        self._error = exc
                raise
            finally:
                with self._lock:
                    self._in_flight -= 1
                    self._last_used = time.monotonic()
            return result

    def close(self) -> None:
        with self._lock:
            self._closed = True
            loop = self._loop
            queue = self._queue
            reply = self._close_reply
            if (
                reply is None
                and not self._close_submitted
                and not self._worker_failed
                and self._thread.is_alive()
                and loop is not None
                and queue is not None
            ):
                reply = Future()
                self._close_reply = reply
                try:
                    loop.call_soon_threadsafe(
                        queue.put_nowait, _Request(operation="close", reply=reply)
                    )
                except RuntimeError:
                    self._close_reply = None
                    reply = None
                else:
                    self._close_submitted = True

        # Waiting and joining happen outside the state lock. Repeated close
        # calls reuse the same reply and always retry the thread join.
        if reply is not None:
            try:
                reply.result(timeout=self._timeout)
            except FutureTimeoutError as exc:
                self._thread.join(timeout=self._timeout)
                raise RuntimeError(
                    f"CAD MCP session close exceeded {self._timeout}s"
                ) from exc
            except Exception as exc:
                self._thread.join(timeout=self._timeout)
                raise RuntimeError(f"CAD MCP session close failed: {exc}") from exc
        self._thread.join(timeout=self._timeout)
        if self._thread.is_alive():
            raise RuntimeError("CAD MCP session worker thread did not exit")


class CadMcpSessionPool:
    """Serialize and reuse one stateful generic CAD MCP session per project."""

    def __init__(
        self,
        *,
        timeout: float = DEFAULT_CAD_MCP_TIMEOUT,
        idle_timeout: float = DEFAULT_CAD_MCP_IDLE_TIMEOUT,
        session_factory: CadMcpSessionFactory | None = None,
    ) -> None:
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("CAD MCP timeout must be positive and finite")
        if not math.isfinite(idle_timeout) or idle_timeout <= 0:
            raise ValueError("CAD MCP idle timeout must be positive and finite")
        self._timeout = timeout
        self._idle_timeout = idle_timeout
        self._session_factory = session_factory or _default_session_factory
        self._entries: dict[Path, _PooledSession] = {}
        self._lock = threading.Lock()
        self._create_lock = threading.Lock()
        self._wake = threading.Event()
        self._reaper: threading.Thread | None = None
        atexit.register(self._close_all_at_exit)

    def _ensure_reaper_locked(self) -> None:
        if self._reaper is not None and self._reaper.is_alive():
            return
        self._reaper = threading.Thread(
            target=self._reap_loop, name="eng-cad-mcp-idle-reaper", daemon=True
        )
        self._reaper.start()

    def _reap_loop(self) -> None:
        interval = min(30.0, max(0.01, self._idle_timeout / 2))
        while True:
            with self._lock:
                if not self._entries:
                    self._reaper = None
                    return
            self._wake.wait(interval)
            self._wake.clear()
            try:
                self.close_idle()
            except Exception:
                # Never let a teardown error kill the background reaper thread.
                pass

    def _get_entry(self, project_dir: str | Path) -> tuple[Path, _PooledSession]:
        project = canonical_cad_project(project_dir)
        with self._lock:
            entry = self._entries.get(project)
        if entry is not None:
            return project, entry

        # Startup and its failure cleanup must not block the pool state lock.
        # The separate creation lock still prevents duplicate project sessions.
        with self._create_lock:
            with self._lock:
                entry = self._entries.get(project)
            if entry is None:
                session = self._session_factory(project, self._timeout)
                entry = _PooledSession(project, session, self._timeout)
                entry.start()
                with self._lock:
                    self._entries[project] = entry
                    self._ensure_reaper_locked()
            return project, entry

    def _evict_failed(
        self, project: Path, entry: _PooledSession, error: Exception
    ) -> None:
        """Remove a broken entry before closing it outside the pool lock."""
        with self._lock:
            removed = self._entries.get(project) is entry
            if removed:
                self._entries.pop(project, None)
            empty = not self._entries
        if removed and empty:
            self._wake.set()
        try:
            entry.close()
        except Exception as cleanup_error:
            error.add_note(f"CAD MCP failure cleanup also failed: {cleanup_error}")

    def _execute(
        self,
        project_dir: str | Path,
        operation: str,
        tool_name: str = "",
        arguments: dict[str, Any] | None = None,
    ) -> tuple[Path, _PooledSession, Any]:
        max_attempts = 3
        for _ in range(max_attempts):
            project, entry = self._get_entry(project_dir)
            try:
                result = entry.execute(operation, tool_name, arguments)
                return project, entry, result
            except _SessionClosed:
                # An idle reaper won the race; retry against a fresh session.
                continue
            except Exception as exc:
                if entry.should_evict(exc):
                    self._evict_failed(project, entry, exc)
                raise
        target = f"{operation} ({tool_name})" if tool_name else operation
        raise RuntimeError(
            f"CAD MCP {target} failed after {max_attempts} attempts: session closed repeatedly"
        )

    def list_tools(self, project_dir: str | Path) -> dict[str, Any]:
        project, entry, tools = self._execute(project_dir, "list_tools")
        return {
            "project_path": str(project),
            "server_version": entry.server_version,
            "protocol_version": entry.protocol_version,
            "tools": tools,
        }

    def call_tool(
        self, project_dir: str | Path, tool_name: str, arguments: dict[str, Any]
    ) -> dict[str, Any]:
        if not isinstance(tool_name, str) or not tool_name.strip():
            raise ValueError("CAD MCP tool_name must be a nonempty string")
        if not isinstance(arguments, dict):
            raise ValueError("CAD MCP arguments must be an object")
        project, entry, result = self._execute(
            project_dir, "call_tool", tool_name.strip(), dict(arguments)
        )
        return {
            "project_path": str(project),
            "server_version": entry.server_version,
            "protocol_version": entry.protocol_version,
            "tool_name": tool_name.strip(),
            "result": result,
        }

    def session_status(self, project_dir: str | Path) -> dict[str, Any]:
        project = canonical_cad_project(project_dir)
        with self._lock:
            entry = self._entries.get(project)
        if entry is None:
            return {
                "active": False,
                "project_path": str(project),
                "idle_timeout": self._idle_timeout,
            }
        return {
            "active": True,
            "project_path": str(project),
            "server_version": entry.server_version,
            "protocol_version": entry.protocol_version,
            "idle_seconds": round(entry.idle_for, 2),
            "idle_timeout": self._idle_timeout,
        }

    def export_preview(
        self,
        project_dir: str | Path,
        *,
        output_path: str | Path | None = None,
        quality: str = "fine",
    ) -> dict[str, Any]:
        project, entry, result = self._execute(
            project_dir,
            "export_preview",
            arguments={"output_path": str(output_path) if output_path else None, "quality": quality},
        )
        return {
            "project_path": str(project),
            "server_version": entry.server_version,
            "protocol_version": entry.protocol_version,
            **result,
        }

    def run_python(
        self,
        project_dir: str | Path,
        *,
        code: str | None = None,
        script_path: str | Path | None = None,
        entrypoint: str = "build",
        parameters: dict[str, Any] | None = None,
        reset_design: bool = False,
        design_name: str = "interactive",
        export_preview: bool = False,
        preview_path: str | Path | None = None,
        preview_quality: str = "fine",
    ) -> dict[str, Any]:
        project, entry, result = self._execute(
            project_dir,
            "run_python",
            arguments={
                "code": code,
                "script_path": str(script_path) if script_path else None,
                "entrypoint": entrypoint,
                "parameters": dict(parameters or {}),
                "reset_design": reset_design,
                "design_name": design_name,
                "export_preview": export_preview,
                "preview_path": str(preview_path) if preview_path else None,
                "preview_quality": preview_quality,
            },
        )
        return {
            "project_path": str(project),
            "server_version": entry.server_version,
            "protocol_version": entry.protocol_version,
            **result,
        }

    def close(self, project_dir: str | Path) -> None:
        project = canonical_cad_project(project_dir)
        with self._lock:
            entry = self._entries.pop(project, None)
            empty = not self._entries
        if entry is not None:
            entry.close()
        if empty:
            self._wake.set()

    def close_idle(self) -> None:
        with self._lock:
            entries = list(self._entries.items())
        expired = [
            (project, entry)
            for project, entry in entries
            if entry.idle_for >= self._idle_timeout
        ]
        if not expired:
            return
        with self._lock:
            selected = [
                (project, entry)
                for project, entry in expired
                if self._entries.get(project) is entry
            ]
            for project, _ in selected:
                self._entries.pop(project, None)
            empty = not self._entries
        for _, entry in selected:
            try:
                entry.close()
            except Exception:
                # Continue closing remaining expired sessions even if one fails.
                pass
        if empty:
            self._wake.set()

    def close_all(self) -> None:
        with self._lock:
            entries = list(self._entries.values())
            self._entries.clear()
        self._wake.set()
        first_error: Exception | None = None
        for entry in entries:
            try:
                entry.close()
            except Exception as exc:
                if first_error is None:
                    first_error = exc
        if first_error is not None:
            raise first_error

    def _close_all_at_exit(self) -> None:
        try:
            self.close_all()
        except Exception:
            pass


default_cad_mcp_pool = CadMcpSessionPool()
