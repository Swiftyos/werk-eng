"""Focused tests for the default SolidCraft CAD build implementation."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from eng_core.adapters.cadquery_adapter import CadBuildAdapter
from eng_core.adapters.solidcraft_adapter import SolidCraftBuildAdapter
from eng_core.adapters.solidcraft_runner import (
    _geometry_from_snapshot,
    _geometry_from_stl,
    _mcp_arguments,
    _placement_matrix,
    _tool_payload,
)
from eng_core.service import EngineeringService


def test_solidcraft_is_default_and_cadquery_remains_explicit(tmp_path: Path) -> None:
    default = EngineeringService(tmp_path)
    assert isinstance(default.cad_build, SolidCraftBuildAdapter)
    assert default.cad_build.name == "cad_build"
    assert default.cad_build.implementation_name == "solidcraft"

    explicit = EngineeringService(tmp_path, cad_build=CadBuildAdapter())
    assert isinstance(explicit.cad_build, CadBuildAdapter)
    assert explicit.cad_build.name == "cad_build"
    assert explicit.cad_build.implementation_name == "cadquery"


def test_placement_matrix_decodes_quantities_and_rotation() -> None:
    matrix = _placement_matrix(
        {
            "translation": {
                "x": {"value": 1, "unit": "cm"},
                "y": {"value": 0, "unit": "mm"},
                "z": 2,
            },
            "angle": 90,
            "axis": [0, 0, 1],
        },
        "mm",
    )
    assert matrix == pytest.approx([0, -1, 0, 10, 1, 0, 0, 0, 0, 0, 1, 2], abs=1e-9)


def test_placement_matrix_decodes_spine_rotation_contract() -> None:
    matrix = _placement_matrix(
        {
            "translation": {
                "x": {"value": 1, "unit": "cm"},
                "y": {"value": 0, "unit": "mm"},
                "z": {"value": 2, "unit": "mm"},
            },
            "rotation": {
                "axis": {"x": 0.0, "y": 0.0, "z": 1.0},
                "angle": {"value": 90, "unit": "deg"},
            },
            "scale": 1.0,
        },
        "mm",
    )
    assert matrix == pytest.approx([0, -1, 0, 10, 1, 0, 0, 0, 0, 0, 1, 2], abs=1e-9)


def test_snapshot_conversion_preserves_indices_and_converts_units(
    tmp_path: Path,
) -> None:
    snapshot = tmp_path / "snapshot.json"
    snapshot.write_text(
        json.dumps(
            {
                "schema": 1,
                "unit": "mm",
                "failures": [],
                "bodies": [
                    {
                        "name": "first",
                        "closed": True,
                        "positions": [[0, 0, 0], [10, 0, 0], [0, 10, 0]],
                        "faces": [{"triangles": [[0, 1, 2]]}],
                    },
                    {
                        "name": "second",
                        "closed": True,
                        "positions": [[0, 0, 20], [10, 0, 20], [0, 10, 20]],
                        "faces": [{"triangles": [[0, 1, 2]]}],
                    },
                ],
            }
        )
    )
    geometry = _geometry_from_snapshot(snapshot, {"total": {"volume_mm3": 1000}}, "cm")
    assert geometry["length_unit"] == "cm"
    assert geometry["volume"] == pytest.approx(1.0)
    assert geometry["volume_unit"] == "cm**3"
    assert geometry["triangles"] == [[0, 1, 2], [3, 4, 5]]
    assert geometry["vertices"][1] == [1.0, 0.0, 0.0]
    assert geometry["bounds"] == {
        "min": [0.0, 0.0, 0.0],
        "max": [1.0, 1.0, 2.0],
    }


def test_snapshot_conversion_rejects_open_bodies(tmp_path: Path) -> None:
    snapshot = tmp_path / "snapshot.json"
    snapshot.write_text(
        json.dumps(
            {
                "schema": 1,
                "unit": "mm",
                "failures": [],
                "bodies": [
                    {
                        "name": "open",
                        "closed": False,
                        "positions": [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
                        "faces": [{"triangles": [[0, 1, 2]]}],
                    }
                ],
            }
        )
    )
    with pytest.raises(RuntimeError, match="not closed"):
        _geometry_from_snapshot(snapshot, {"total": {"volume_mm3": 1}}, "mm")


def test_mcp_arguments_require_explicit_existing_paths(tmp_path: Path) -> None:
    arguments = _mcp_arguments([tmp_path])
    assert arguments[:6] == [
        "mcp",
        "--headless",
        "--structured",
        "--all-tools",
        "--param-check",
        "strict",
    ]
    assert arguments[-1] == "--require-allow-path"
    assert str(tmp_path.resolve()) in arguments
    with pytest.raises(RuntimeError, match="existing directory"):
        _mcp_arguments([tmp_path / "missing"])


def test_mcp_tool_errors_are_not_treated_as_success() -> None:
    result = SimpleNamespace(
        isError=True,
        content=[SimpleNamespace(text="command failed")],
        structuredContent=None,
    )
    with pytest.raises(RuntimeError, match="command failed"):
        _tool_payload(result, "call_command")


def _write_ascii_triangle(path: Path) -> None:
    path.write_text(
        """solid triangle
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 10 0 0
vertex 0 10 0
endloop
endfacet
endsolid triangle
""",
        encoding="utf-8",
    )


def test_stl_conversion_deduplicates_vertices_and_preserves_exact_volume(
    tmp_path: Path,
) -> None:
    stl = tmp_path / "plate.stl"
    _write_ascii_triangle(stl)
    geometry = _geometry_from_stl(
        stl,
        {
            "bodies": [{"name": "plate", "closed": True}],
            "total": {"volume_mm3": 1000},
        },
        "cm",
    )
    assert geometry["vertices"] == [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]
    assert geometry["triangles"] == [[0, 1, 2]]
    assert geometry["volume"] == pytest.approx(1.0)
    assert geometry["bounds"] == {"min": [0.0, 0.0, 0.0], "max": [1.0, 1.0, 0.0]}


def test_stl_conversion_rejects_open_bodies(tmp_path: Path) -> None:
    stl = tmp_path / "open.stl"
    _write_ascii_triangle(stl)
    with pytest.raises(RuntimeError, match="not closed"):
        _geometry_from_stl(
            stl,
            {
                "bodies": [{"name": "open", "closed": False}],
                "total": {"volume_mm3": 1},
            },
            "mm",
        )


def test_solidcraft_decode_parameters_recursive_and_rejects_bool() -> None:
    from eng_core.adapters.solidcraft_runner import _decode_parameters

    decoded = _decode_parameters(
        {
            "nested": {
                "length": {"value": 10, "unit": "mm"},
                "items": [{"value": 2, "unit": "m^2"}],
            },
            "flag": True,
        }
    )
    assert decoded["nested"]["length"].to("mm").magnitude == pytest.approx(10.0)
    assert decoded["nested"]["items"][0].to("m**2").magnitude == pytest.approx(2.0)
    assert decoded["flag"] is True

    with pytest.raises(ValueError, match="finite number"):
        _decode_parameters({"bad": {"value": True, "unit": "mm"}})


def test_solidcraft_load_entrypoint_redirects_stdout_to_stderr(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from eng_core.adapters.solidcraft_runner import _load_entrypoint

    script = tmp_path / "noisy.py"
    script.write_text("print('import noise')\ndef build(p, design=None):\n    pass\n")
    fn = _load_entrypoint(script, "build", node_id="part_a")
    assert callable(fn)
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "import noise" in captured.err


def test_cad_build_adapter_resets_metadata_and_checks_outputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from eng_core.adapters.base import AdapterError
    from eng_core.adapters.cadquery_adapter import CadBuildAdapter
    from eng_core.models import Node, NodeKind, Source

    script = tmp_path / "scripts" / "p.py"
    script.parent.mkdir(parents=True)
    script.write_text("def build(p):\n    pass\n")
    node = Node(
        id="plate",
        kind=NodeKind.PART,
        source=Source(script="scripts/p.py", entrypoint="build"),
    )
    adapter = CadBuildAdapter()
    adapter.run_metadata["stale_key"] = "old"
    captured: dict[str, object] = {}

    def capture_request(
        request: dict[str, object], project: Path, timeout: float
    ) -> dict[str, object]:
        del project, timeout
        captured.update(request)
        return {}

    monkeypatch.setattr(adapter, "_execute", capture_request)

    with pytest.raises(AdapterError, match="plate"):
        adapter.build_node(node, tmp_path, tmp_path / "run1")
    assert "stale_key" not in adapter.run_metadata
    assert captured["mesh_relative_tolerance"] == 0.0001
    assert captured["mesh_angular_tolerance"] == 0.05
    assert captured["mesh_quality"] == "finest"
