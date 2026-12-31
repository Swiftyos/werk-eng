"""Focused tests for the project-scoped generic CAD MCP bridge."""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import AsyncIterator, Iterable
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace, TracebackType
from typing import Any, cast

import pytest
from eng_core.adapters import solidcraft_runner as runner
from eng_core.cad_mcp import CadMcpSessionPool
from eng_core.service import EngineeringService
from mcp import StdioServerParameters


class FakeCadSession:
    def __init__(self, project: Path) -> None:
        self.project = project
        self.server_version = "fake-cad-1.2.3"
        self.protocol_version = "2025-06-18"
        self.state: dict[str, Any] = {}
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.entered = 0
        self.exited = 0
        self.exited_event = threading.Event()
        self.started_event = threading.Event()
        self.release_event = threading.Event()
        self.active = 0
        self.max_active = 0

    async def __aenter__(self) -> FakeCadSession:
        self.entered += 1
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.exited += 1
        self.exited_event.set()

    async def list_tools(self) -> list[dict[str, Any]]:
        return [
            {
                "name": "measure",
                "description": "Measure the current design",
                "input_schema": {"type": "object"},
            }
        ]

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        self.active += 1
        self.max_active = max(self.max_active, self.active)
        self.calls.append((name, arguments))
        try:
            if name == "new_design":
                self.state["name"] = arguments["name"]
                return {"result": {"created": True}, "name": arguments["name"]}
            if name == "measure":
                return {"result": {"name": self.state.get("name")}}
            if name == "work":
                await asyncio.sleep(0.02)
                return {"value": arguments["value"]}
            if name == "hang":
                await asyncio.sleep(0.5)
            if name == "block":
                self.started_event.set()
                while not self.release_event.is_set():
                    await asyncio.sleep(0.005)
                return {"released": True}
            if name == "tool_error":
                raise RuntimeError("tool rejected")
            if name == "fail":
                raise OSError("transport disconnected")
            raise ValueError(f"Unknown fake tool: {name}")
        finally:
            self.active -= 1


def fake_pool(
    sessions: list[FakeCadSession],
    *,
    idle_timeout: float = 10.0,
    timeout: float = 0.2,
) -> CadMcpSessionPool:
    def factory(project: Path, timeout: float) -> FakeCadSession:
        del timeout
        session = FakeCadSession(project)
        sessions.append(session)
        return session

    return CadMcpSessionPool(
        timeout=timeout, idle_timeout=idle_timeout, session_factory=factory
    )


def test_service_reuses_one_canonical_project_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import eng_core.service as service_module

    project = tmp_path / "project"
    project.mkdir()
    sessions: list[FakeCadSession] = []
    pool = fake_pool(sessions)
    monkeypatch.setattr(service_module, "default_cad_mcp_pool", pool)
    first = EngineeringService(project)
    alias = project.parent / project.name / ".." / project.name
    second = EngineeringService(alias)
    try:
        listed = first.cad_mcp_list_tools()
        assert listed == {
            "project_path": str(project.resolve()),
            "server_version": "fake-cad-1.2.3",
            "protocol_version": "2025-06-18",
            "tools": [
                {
                    "name": "measure",
                    "description": "Measure the current design",
                    "input_schema": {"type": "object"},
                }
            ],
        }
        created = first.cad_mcp_call_tool("new_design", {"name": "stateful"})
        assert created["result"] == {
            "result": {"created": True},
            "name": "stateful",
        }
        measured = second.cad_mcp_call_tool("measure", {})
        assert measured["result"] == {"result": {"name": "stateful"}}
        assert measured["tool_name"] == "measure"
        assert len(sessions) == 1
        assert sessions[0].entered == 1

        second.close_cad_mcp()
        assert sessions[0].exited_event.wait(1)
        assert sessions[0].exited == 1
    finally:
        pool.close_all()


def test_calls_are_serialized_per_project(tmp_path: Path) -> None:
    sessions: list[FakeCadSession] = []
    pool = fake_pool(sessions)
    service = EngineeringService(tmp_path, cad_mcp_pool=pool)
    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(
                executor.map(
                    lambda value: service.cad_mcp_call_tool("work", {"value": value}),
                    [1, 2],
                )
            )
        assert [result["result"]["value"] for result in results] == [1, 2]
        assert len(sessions) == 1
        assert sessions[0].max_active == 1
    finally:
        pool.close_all()


def test_idle_cleanup_closes_session(tmp_path: Path) -> None:
    sessions: list[FakeCadSession] = []
    pool = fake_pool(sessions, idle_timeout=0.03)
    service = EngineeringService(tmp_path, cad_mcp_pool=pool)
    try:
        service.cad_mcp_list_tools()
        assert sessions[0].exited_event.wait(1)
        service.cad_mcp_list_tools()
        assert len(sessions) == 2
    finally:
        pool.close_all()


def test_project_and_call_validation(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    missing = tmp_path / "missing"
    file_path = tmp_path / "file"
    file_path.write_text("not a directory", encoding="utf-8")
    link = tmp_path / "link"
    link.symlink_to(project, target_is_directory=True)
    sessions: list[FakeCadSession] = []
    pool = fake_pool(sessions)
    try:
        for invalid in (missing, file_path, link):
            service = EngineeringService(invalid, cad_mcp_pool=pool)
            with pytest.raises(ValueError, match="project root"):
                service.cad_mcp_list_tools()

        service = EngineeringService(project, cad_mcp_pool=pool)
        with pytest.raises(ValueError, match="tool_name"):
            service.cad_mcp_call_tool("  ", {})
        with pytest.raises(ValueError, match="arguments"):
            service.cad_mcp_call_tool("measure", cast(Any, []))
        assert sessions == []
    finally:
        pool.close_all()


def test_transport_errors_evict_and_next_call_uses_fresh_session(
    tmp_path: Path,
) -> None:
    sessions: list[FakeCadSession] = []
    pool = fake_pool(sessions)
    service = EngineeringService(tmp_path, cad_mcp_pool=pool)
    try:
        with pytest.raises(OSError, match="transport disconnected"):
            service.cad_mcp_call_tool("fail", {})
        assert sessions[0].exited_event.wait(1)

        result = service.cad_mcp_call_tool("measure", {})
        assert result["result"] == {"result": {"name": None}}
        assert len(sessions) == 2
    finally:
        pool.close_all()


def test_timeout_evicts_and_next_call_uses_fresh_session(tmp_path: Path) -> None:
    sessions: list[FakeCadSession] = []
    pool = fake_pool(sessions, timeout=0.03)
    service = EngineeringService(tmp_path, cad_mcp_pool=pool)
    try:
        with pytest.raises(RuntimeError, match="exceeded"):
            service.cad_mcp_call_tool("hang", {})
        assert sessions[0].exited_event.wait(1)

        result = service.cad_mcp_call_tool("measure", {})
        assert result["result"] == {"result": {"name": None}}
        assert len(sessions) == 2
        assert sessions[0] is not sessions[1]
    finally:
        pool.close_all()


def test_tool_error_does_not_evict_healthy_session(tmp_path: Path) -> None:
    sessions: list[FakeCadSession] = []
    pool = fake_pool(sessions)
    service = EngineeringService(tmp_path, cad_mcp_pool=pool)
    try:
        with pytest.raises(RuntimeError, match="tool rejected"):
            service.cad_mcp_call_tool("tool_error", {})
        result = service.cad_mcp_call_tool("measure", {})
        assert result["result"] == {"result": {"name": None}}
        assert len(sessions) == 1
        assert sessions[0].exited == 0
    finally:
        pool.close_all()


def test_startup_failure_is_cleaned_and_not_cached(tmp_path: Path) -> None:
    sessions: list[FakeCadSession] = []

    class FailingStartSession(FakeCadSession):
        async def __aenter__(self) -> FailingStartSession:
            raise OSError("start failed")

    def factory(project: Path, timeout: float) -> FakeCadSession:
        del timeout
        session = (
            FailingStartSession(project) if not sessions else FakeCadSession(project)
        )
        sessions.append(session)
        return session

    pool = CadMcpSessionPool(timeout=0.05, idle_timeout=10.0, session_factory=factory)
    try:
        with pytest.raises(RuntimeError, match="Could not open"):
            pool.list_tools(tmp_path)
        assert len(sessions) == 1
        assert not any(
            thread.name == f"eng-cad-mcp-{tmp_path.name}" and thread.is_alive()
            for thread in threading.enumerate()
        )

        result = pool.list_tools(tmp_path)
        assert result["server_version"] == "fake-cad-1.2.3"
        assert len(sessions) == 2
    finally:
        pool.close_all()


def test_idle_inspection_does_not_wait_for_active_call(tmp_path: Path) -> None:
    sessions: list[FakeCadSession] = []
    pool = fake_pool(sessions, timeout=0.5)
    service = EngineeringService(tmp_path, cad_mcp_pool=pool)
    _, entry = pool._get_entry(tmp_path)
    timer: threading.Timer | None = None
    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(service.cad_mcp_call_tool, "block", {})
            assert sessions[0].started_event.wait(1)
            timer = threading.Timer(0.3, sessions[0].release_event.set)
            timer.start()

            started = time.monotonic()
            idle_for = entry.idle_for
            elapsed = time.monotonic() - started
            assert idle_for == 0.0
            assert elapsed < 0.15

            sessions[0].release_event.set()
            assert future.result(timeout=1)["result"] == {"released": True}
    finally:
        if timer is not None:
            timer.cancel()
        if sessions:
            sessions[0].release_event.set()
        pool.close_all()


def test_default_factory_grants_only_canonical_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import eng_core.cad_mcp as cad_mcp

    project = tmp_path / "project"
    project.mkdir()
    captured: list[dict[str, Any]] = []

    class RecordingSession(FakeCadSession):
        def __init__(
            self,
            allowed_paths: Iterable[Path],
            timeout: float,
            *,
            cwd: str | Path | None = None,
            probe_contracts: bool = True,
        ) -> None:
            super().__init__(project)
            captured.append(
                {
                    "allowed_paths": list(allowed_paths),
                    "timeout": timeout,
                    "cwd": cwd,
                    "probe_contracts": probe_contracts,
                }
            )

    monkeypatch.setattr(cad_mcp, "SolidCraftMcpSession", RecordingSession)
    pool = CadMcpSessionPool(timeout=0.2, idle_timeout=10.0)
    try:
        result = pool.list_tools(project)
        assert result["project_path"] == str(project.resolve())
        assert captured == [
            {
                "allowed_paths": [project.resolve()],
                "timeout": 0.2,
                "cwd": project.resolve(),
                "probe_contracts": False,
            }
        ]
    finally:
        pool.close_all()


def test_solidcraft_generic_session_cwd_schemas_results_and_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured_servers: list[StdioServerParameters] = []
    list_calls = 0

    class FakeClient:
        def __init__(self, read: Any, write: Any) -> None:
            del read, write

        async def __aenter__(self) -> FakeClient:
            return self

        async def __aexit__(
            self,
            exc_type: type[BaseException] | None,
            exc: BaseException | None,
            traceback: TracebackType | None,
        ) -> None:
            return None

        async def initialize(self) -> Any:
            return SimpleNamespace(
                serverInfo=SimpleNamespace(version="cad-4.5.6"),
                protocolVersion="2025-06-18",
            )

        async def list_tools(self) -> Any:
            nonlocal list_calls
            list_calls += 1
            return SimpleNamespace(
                tools=[
                    SimpleNamespace(
                        name="measure",
                        description="Measure design",
                        inputSchema={"type": "object"},
                    )
                ]
            )

        async def call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
            if name == "transport":
                raise OSError("disconnected")
            if name == "slow":
                await asyncio.sleep(1)
            if name == "fail":
                return SimpleNamespace(
                    isError=True,
                    content=[SimpleNamespace(text="bad CAD input")],
                    structuredContent=None,
                )
            return SimpleNamespace(
                isError=False,
                content=[],
                structuredContent={
                    "result": {"name": arguments.get("name")},
                    "metadata": {"preserved": True},
                },
            )

    @asynccontextmanager
    async def fake_stdio(
        server: StdioServerParameters,
    ) -> AsyncIterator[tuple[Any, Any]]:
        captured_servers.append(server)
        yield object(), object()

    monkeypatch.setattr(runner, "find_cli", lambda: Path("/fake-cad"))
    monkeypatch.setattr(runner, "stdio_client", fake_stdio)
    monkeypatch.setattr(runner, "ClientSession", FakeClient)

    async def scenario() -> None:
        async with runner.SolidCraftMcpSession(
            [tmp_path],
            0.02,
            cwd=tmp_path,
            probe_contracts=False,
        ) as session:
            assert session.server_version == "cad-4.5.6"
            assert session.protocol_version == "2025-06-18"
            assert await session.list_tools() == [
                {
                    "name": "measure",
                    "description": "Measure design",
                    "input_schema": {"type": "object"},
                }
            ]
            assert await session.call_tool("new_design", {"name": "demo"}) == {
                "result": {"name": "demo"},
                "metadata": {"preserved": True},
            }
            with pytest.raises(RuntimeError, match="bad CAD input"):
                await session.call_tool("fail", {})
            with pytest.raises(runner.SolidCraftMcpTransportError, match="call failed"):
                await session.call_tool("transport", {})
            with pytest.raises(runner.SolidCraftMcpTimeoutError, match="exceeded"):
                await session.call_tool("slow", {})

    asyncio.run(scenario())
    assert list_calls == 1
    assert len(captured_servers) == 1
    server = captured_servers[0]
    assert server.cwd == str(tmp_path.resolve())
    assert server.args is not None
    assert server.args.count("--allow-path") == 1
    allow_index = server.args.index("--allow-path")
    assert server.args[allow_index + 1] == str(tmp_path.resolve())
    assert server.args[-1] == "--require-allow-path"
    assert {
        "--headless",
        "--structured",
        "--param-check",
        "strict",
    } <= set(server.args)
    assert "--all-tools" not in server.args


@pytest.mark.slow
def test_real_cad_mcp_bridge_persists_and_confines_project(tmp_path: Path) -> None:
    project = tmp_path / "selected-project"
    outside = tmp_path / "outside"
    project.mkdir()
    outside.mkdir()
    pool = CadMcpSessionPool(timeout=60, idle_timeout=300)
    service = EngineeringService(project, cad_mcp_pool=pool)
    try:
        listed = service.cad_mcp_list_tools()
        assert listed["server_version"]
        assert listed["protocol_version"]
        listed_names = {tool["name"] for tool in listed["tools"]}
        assert {"call_command", "batch", "run_script", "measure"} <= listed_names
        assert len(listed_names) <= 15

        service.cad_mcp_call_tool("new_design", {"name": "Bridge probe"})
        service.cad_mcp_call_tool(
            "call_command",
            {
                "id": "solid.box",
                "params": {"length": 10, "width": 20, "height": 30},
            },
        )
        measured = service.cad_mcp_call_tool("measure", {"summary": True})
        assert measured["result"]["result"]["total"]["volume_mm3"] == 6000.0

        service.cad_mcp_call_tool("save", {"path": str(project / "probe.sc")})
        assert (project / "probe.sc").is_file()
        with pytest.raises(RuntimeError, match="outside the folders"):
            service.cad_mcp_call_tool("save", {"path": str(outside / "escape.sc")})
        assert not (outside / "escape.sc").exists()

        status = service.cad_mcp_session_status()
        assert status["active"] is True
        assert status["server_version"]

        py_res = service.cad_mcp_run_python(
            code=(
                "design.cmd.solid.box(length=10, width=10, height=5, body_name='py_block')\n"
                "design.assert_closed()\n"
                "design.assert_volume(500.0, body='py_block')\n"
                "print('built py_block')\n"
            ),
            reset_design=True,
            design_name="Python warm test",
            export_preview=True,
        )
        assert "built py_block" in py_res["stdout"]
        assert "+ py_block:" in py_res["changes"]
        assert py_res["preview_glb_path"] is not None
        assert Path(py_res["preview_glb_path"]).is_file()
        assert py_res["warnings"] == []
    finally:
        pool.close_all()


def test_cad_mcp_close_idle_continues_on_close_error_and_retry_is_capped(
    tmp_path: Path,
) -> None:
    from eng_core.cad_mcp import _SessionClosed

    p1 = tmp_path / "p1"
    p2 = tmp_path / "p2"
    p1.mkdir()
    p2.mkdir()
    closed_projects: list[str] = []

    class FakeEntry:
        def __init__(self, label: str, fail_close: bool = False) -> None:
            self.label = label
            self.fail_close = fail_close
            self.idle_for = 999.0
            self.server_version = "1.0"
            self.protocol_version = "2025-06-18"

        def close(self) -> None:
            closed_projects.append(self.label)
            if self.fail_close:
                raise RuntimeError("boom on close")

        def execute(
            self,
            operation: str,
            tool_name: str = "",
            arguments: dict[str, Any] | None = None,
        ) -> Any:
            del operation, tool_name, arguments
            raise _SessionClosed("always closed")

    pool = CadMcpSessionPool(idle_timeout=1.0)
    try:
        pool._entries[p1.resolve()] = FakeEntry("p1", fail_close=True)  # type: ignore[assignment]
        pool._entries[p2.resolve()] = FakeEntry("p2", fail_close=False)  # type: ignore[assignment]
        pool.close_idle()
        assert set(closed_projects) == {"p1", "p2"}
        assert pool._entries == {}

        # Cap _SessionClosed retries instead of spinning forever.
        pool._entries[p1.resolve()] = FakeEntry("p1")  # type: ignore[assignment]
        with pytest.raises(RuntimeError, match="3 attempts"):
            pool._execute(p1, "call_tool", "solid.box", {})
    finally:
        pool._entries.clear()


def test_cad_mcp_timeout_includes_tool_name(tmp_path: Path) -> None:
    project = tmp_path / "timeout_proj"
    project.mkdir()

    class SlowSession(FakeCadSession):
        async def call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
            del name, arguments
            await asyncio.sleep(0.5)
            return {}

    pool = CadMcpSessionPool(
        timeout=0.05,
        idle_timeout=10.0,
        session_factory=lambda proj, _timeout: SlowSession(proj),
    )
    try:
        with pytest.raises(RuntimeError, match=r"call_tool \(solid\.box\) exceeded"):
            pool.call_tool(project, "solid.box", {})
    finally:
        pool.close_all()
