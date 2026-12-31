from __future__ import annotations

import asyncio
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[3]


def test_stdio_mcp_exposes_typed_core_tools(tmp_path: Path) -> None:
    async def scenario() -> None:
        server = StdioServerParameters(
            command=sys.executable, args=["-m", "eng_mcp"], cwd=str(ROOT)
        )
        async with stdio_client(server) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                tools = await session.list_tools()
                names = {tool.name for tool in tools.tools}
                expected = {
                    "eng_create_project",
                    "eng_write_source",
                    "eng_inspect",
                    "eng_validate",
                    "eng_build",
                    "eng_run",
                    "eng_get_run",
                    "eng_update_node",
                    "eng_list_adapters",
                    "eng_probe_adapters",
                    "eng_validate_workshop",
                    "eng_evaluate_workshop",
                    "eng_generate_traveler",
                    "eng_ingest_traveler_readings",
                    "eng_execute_hardware",
                    "eng_list_hardware_drivers",
                    "eng_cad_mcp_list_tools",
                    "eng_cad_mcp_call_tool",
                    "eng_history",
                    "eng_diff",
                    "eng_branch",
                    "eng_checkout",
                    "eng_rollback",
                    "eng_export_yaml",
                    "eng_import_yaml",
                }
                assert expected <= names
                assert len(tools.tools) == len(expected)
                for tool in tools.tools:
                    assert tool.annotations is not None, tool.name
                    assert isinstance(tool.annotations.readOnlyHint, bool), tool.name
                    assert isinstance(tool.annotations.destructiveHint, bool), tool.name
                read_only_tools = {
                    tool.name
                    for tool in tools.tools
                    if tool.annotations and tool.annotations.readOnlyHint
                }
                assert {
                    "eng_inspect",
                    "eng_validate",
                    "eng_get_run",
                    "eng_list_adapters",
                    "eng_probe_adapters",
                    "eng_validate_workshop",
                    "eng_list_hardware_drivers",
                    "eng_cad_mcp_list_tools",
                    "eng_history",
                    "eng_diff",
                } == read_only_tools
                run_tool = next(tool for tool in tools.tools if tool.name == "eng_run")
                force_build = run_tool.inputSchema["properties"]["force_build"]
                assert force_build["type"] == "boolean"
                assert force_build["default"] is False
                cad_call = next(
                    tool for tool in tools.tools if tool.name == "eng_cad_mcp_call_tool"
                )
                cad_properties = cad_call.inputSchema["properties"]
                assert cad_call.annotations is not None
                assert cad_call.annotations.readOnlyHint is False
                cad_list = next(
                    tool
                    for tool in tools.tools
                    if tool.name == "eng_cad_mcp_list_tools"
                )
                assert cad_list.annotations is not None
                assert cad_list.annotations.readOnlyHint is True
                assert cad_properties["tool_name"]["type"] == "string"
                assert cad_properties["arguments"]["type"] == "object"

                project = tmp_path / "mcp-project"
                created = await session.call_tool(
                    "eng_create_project",
                    {
                        "project_path": str(project),
                        "name": "MCP Example",
                        "description": "Generic test project",
                    },
                )
                assert not created.isError
                assert created.structuredContent is not None
                assert created.structuredContent["validation"]["valid"] is True
                assert created.structuredContent["project_path"] == str(
                    project.resolve()
                )

                written = await session.call_tool(
                    "eng_write_source",
                    {
                        "project_path": str(project),
                        "path": "scripts/nested/example.py",
                        "content": "VALUE = 42\n",
                    },
                )
                assert not written.isError
                assert written.structuredContent is not None
                assert written.structuredContent["path"] == "scripts/nested/example.py"
                assert written.structuredContent["created"] is True
                assert (
                    project / "scripts" / "nested" / "example.py"
                ).read_text() == "VALUE = 42\n"

                # Exercise new versioning tools over stdio MCP
                hist = await session.call_tool(
                    "eng_history",
                    {"project_path": str(project)},
                )
                assert not hist.isError
                assert hist.structuredContent is not None
                assert len(hist.structuredContent["revisions"]) == 1
                rev1_id = hist.structuredContent["revisions"][0]["revision_id"]

                upd = await session.call_tool(
                    "eng_update_node",
                    {
                        "project_path": str(project),
                        "node_id": "root",
                        "patch": {"description": "Updated via MCP"},
                        "expected_revision_id": rev1_id,
                    },
                )
                assert not upd.isError
                assert upd.structuredContent is not None
                assert upd.structuredContent["revision_id"] != rev1_id

                diff_res = await session.call_tool(
                    "eng_diff",
                    {
                        "project_path": str(project),
                        "from_ref": rev1_id,
                        "to_ref": "HEAD",
                    },
                )
                assert not diff_res.isError
                assert diff_res.structuredContent is not None
                assert diff_res.structuredContent["changes"][0]["node_id"] == "root"

                br = await session.call_tool(
                    "eng_branch",
                    {
                        "project_path": str(project),
                        "name": "trade-1",
                        "from_ref": rev1_id,
                    },
                )
                assert not br.isError
                assert br.structuredContent is not None
                assert br.structuredContent["name"] == "refs/heads/trade-1"

                co = await session.call_tool(
                    "eng_checkout",
                    {"project_path": str(project), "ref": "trade-1"},
                )
                assert not co.isError
                assert co.structuredContent is not None
                assert co.structuredContent["head_ref"] == "refs/heads/trade-1"

                rb = await session.call_tool(
                    "eng_rollback",
                    {"project_path": str(project), "to_ref": rev1_id},
                )
                assert not rb.isError

                exp = await session.call_tool(
                    "eng_export_yaml",
                    {"project_path": str(project)},
                )
                assert not exp.isError

                imp = await session.call_tool(
                    "eng_import_yaml",
                    {"project_path": str(project)},
                )
                assert not imp.isError
                assert imp.structuredContent is not None
                assert imp.structuredContent["imported"] is False

                result = await session.call_tool(
                    "eng_validate",
                    {"project_path": str(ROOT / "examples" / "bracket_assembly")},
                )
                assert not result.isError
                assert result.structuredContent is not None
                report = result.structuredContent
                assert report["valid"] is True
                assert report["node_count"] == 3

                adapters = await session.call_tool(
                    "eng_list_adapters",
                    {"project_path": str(ROOT / "examples" / "bracket_assembly")},
                )
                assert not adapters.isError
                assert adapters.structuredContent is not None
                assert set(adapters.structuredContent["adapters"]) == {
                    "geometry_check",
                    "robotics_sim",
                    "workshop_dfm",
                    "geometric_dfm",
                    "feature_based_dfm",
                    "fdm_dfm",
                    "meshing",
                    "modeling",
                    "structural_analysis",
                    "multiphysics",
                    "cfd",
                    "aerodynamics",
                    "pcb_design",
                    "pcb_dfm",
                    "circuit_sim",
                    "rf_network",
                    "electromagnetics",
                    "antenna_analysis",
                    "materials",
                    "standard_parts",
                    "mdo",
                }

                probed = await session.call_tool(
                    "eng_probe_adapters", {"backend": "auto"}
                )
                assert not probed.isError
                assert probed.structuredContent is not None
                assert len(probed.structuredContent["adapters"]) == 21

                ws = await session.call_tool(
                    "eng_validate_workshop",
                    {
                        "workshop_path": str(
                            ROOT / "examples" / "workshops" / "starter-lab.yaml"
                        )
                    },
                )
                assert not ws.isError
                assert ws.structuredContent is not None
                assert ws.structuredContent["valid"] is True
                assert ws.structuredContent["workshop_id"] == "starter-lab"

                drivers = await session.call_tool(
                    "eng_list_hardware_drivers",
                    {"project_path": str(ROOT / "examples" / "bracket_assembly")},
                )
                assert not drivers.isError
                assert drivers.structuredContent is not None
                driver_names = {d["name"] for d in drivers.structuredContent["drivers"]}
                assert {
                    "scpi",
                    "serial_psu",
                    "sigrok_cli",
                    "fabrication_queue",
                } <= driver_names

    asyncio.run(scenario())


def test_mcp_service_reuses_cached_registry(tmp_path: Path) -> None:
    from eng_mcp.server import _cached_registry, service

    first = service(str(tmp_path))
    second = service(str(tmp_path))
    assert first.registry is second.registry
    assert first.registry is _cached_registry()


def test_mcp_error_formatting_is_concise_and_actionable(tmp_path: Path) -> None:
    import pytest
    import yaml
    from eng_core.adapters.base import AdapterError
    from eng_core.hardware.base import (
        HardwareApprovalError,
        HardwareError,
        HardwareSafetyError,
    )
    from eng_core.models import Quantity
    from eng_mcp.server import (
        _format_tool_error,
        eng_create_project,
        eng_get_run,
        eng_update_node,
    )
    from pydantic import ValidationError

    try:
        Quantity.model_validate({"value": "bad", "unit": "mm"})
    except ValidationError as exc:
        formatted = _format_tool_error(exc)
        assert "errors.pydantic.dev" not in formatted
        assert "value:" in formatted
        assert "eng_validate" in formatted

    assert "eng_list_adapters" in _format_tool_error(AdapterError("missing solver"))
    assert "approved" in _format_tool_error(HardwareApprovalError("no approval"))
    assert "safety_limits" in _format_tool_error(HardwareSafetyError("too hot"))
    assert "eng_validate_workshop" in _format_tool_error(HardwareError("bad port"))
    assert "eng_validate" in _format_tool_error(yaml.YAMLError("bad yaml"))
    assert "eng_create_project" in _format_tool_error(FileNotFoundError("spine.yaml"))
    assert "Filesystem error" in _format_tool_error(
        OSError(13, "Permission denied", "x")
    )

    project = tmp_path / "err-project"
    eng_create_project(str(project), "Err Project")
    with pytest.raises(ValueError, match="eng_inspect"):
        eng_get_run(str(project), "does-not-exist")
    with pytest.raises(ValueError, match="available nodes: root"):
        eng_update_node(str(project), "missing_node", {"description": "hi"})
