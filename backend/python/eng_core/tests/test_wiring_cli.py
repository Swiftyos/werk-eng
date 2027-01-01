"""The public request contract used by agent tools and the viewer."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml
from eng_core.adapters.wiring_cli import DEFAULT, run_request

WIRE = {
    "id": "W1",
    "from": "A.1",
    "to": "B.1",
    "awg": 22,
    "color": "red",
    "diameter_mm": 2,
    "min_bend_radius_mm": 4,
}


def run(root: Path, action: str, **patch: Any) -> dict[str, Any]:
    return run_request({"project_dir": str(root), "action": action, "patch": patch})


@pytest.fixture
def harness(tmp_path: Path) -> Path:
    target = tmp_path / DEFAULT
    target.parent.mkdir()
    target.write_text("""
assembly: {reference: custom}
connectors:
  A: {pins: &pins ['1']}
  B: {pins: *pins}
physical:
  ports:
    A.1: {position_mm: [0, 0, 0]}
    B.1: {position_mm: [100, 0, 0]}
wires: []
""")
    return target


def test_round_trip(tmp_path: Path, harness: Path) -> None:
    original = yaml.safe_load(harness.read_bytes())
    result = run(tmp_path, "connect", **WIRE)
    assert result["physical"]["routes"][0]["id"] == "W1"
    assert result["document"]["wires"] == [WIRE]
    run(tmp_path, "add_clip", id="C1", position_mm=[50, 10, 0])
    run(tmp_path, "route", id="W1", route={"via": ["C1", [70, 10, 0]], "slack_pct": 8})
    run(tmp_path, "update", id="W1", route={"slack_pct": 9}, awg=20)
    run(
        tmp_path,
        "bundle",
        id="L",
        wires=["W1"],
        covering="sleeve",
        route={"via": ["C1"]},
    )
    run(tmp_path, "bundle", id="L", wires=["W1"], covering="tape")
    data = yaml.safe_load(harness.read_bytes())
    assert data["assembly"] == original["assembly"]
    assert data["connectors"] == original["connectors"]
    assert data["physical"]["features"]["C1"]["position_mm"] == [50, 10, 0]
    assert data["physical"]["bundles"] == [
        {"id": "L", "wires": ["W1"], "covering": "tape", "route": {"via": ["C1"]}}
    ]
    assert data["wires"][0]["route"] == {"via": ["C1", [70, 10, 0]], "slack_pct": 9}
    before = harness.read_bytes()
    for action in ("inspect", "list_ports", "validate"):
        assert run(tmp_path, action)["document"] == data
    assert (
        run(tmp_path, "preview", id="W1", awg=24)["document"]["wires"][0]["awg"] == 24
    )
    files = run(tmp_path, "export")["exports"]
    assert files and all((tmp_path / file).is_file() for file in files)
    assert harness.read_bytes() == before


def test_invalid_and_failed_edits(
    tmp_path: Path, harness: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    run(tmp_path, "connect", **WIRE)
    original = harness.read_bytes()
    with pytest.raises(ValueError):
        run(tmp_path, "connect", **WIRE)
    with pytest.raises(ValueError):
        run(tmp_path, "update", id="W1", route={"via": [[0, 0]]})
    with pytest.raises(ValueError):
        run(tmp_path, "update", id="unknown", awg=12)

    def fail(*args: object) -> None:
        raise OSError("commit failed")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError, match="commit failed"):
        run(tmp_path, "update", id="W1", awg=12)
    assert harness.read_bytes() == original
    assert list(harness.parent.iterdir()) == [harness]


def test_confined_paths(tmp_path: Path, harness: Path) -> None:
    project = tmp_path / "inner"
    project.mkdir()
    (project / "electronics").symlink_to(harness.parent)
    for name in (DEFAULT, "../" + DEFAULT, str(harness), "foo.txt"):
        with pytest.raises(ValueError):
            run_request(
                {
                    "project_dir": str(project),
                    "harness_path": name,
                    "action": "connect",
                    "patch": WIRE,
                }
            )
    assert yaml.safe_load(harness.read_bytes())["wires"] == []
    harness.write_text("wires: []\nwires: []\n")
    with pytest.raises(ValueError, match="Duplicate"):
        run(tmp_path, "connect", **WIRE)


def test_repair_only_improves(
    tmp_path: Path, harness: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    run(tmp_path, "connect", **WIRE, route={"via": [[20, 20, 0]], "slack_pct": 8})
    original = harness.read_bytes()
    regression = True

    def solve(document: dict[str, Any]) -> dict[str, Any]:
        auto = document["wires"][0]["route"].get("mode") == "auto"
        issues = [{"wire": "W1", "code": "collision"}]
        if auto:
            issues = [{"wire": "W2", "code": "collision"}] if regression else []
        return {
            "routes": [{"id": "W1", "points": [[0, 0, 0], [100, 0, 0]]}],
            "issues": issues,
        }

    monkeypatch.setattr("eng_core.physical_wiring.solve_physical", solve)
    assert not run(tmp_path, "repair", id="W1")["changed"]
    assert harness.read_bytes() == original
    regression = False
    assert run(tmp_path, "repair", id="W1")["changed"]
    assert yaml.safe_load(harness.read_bytes())["wires"][0]["route"] == {
        "mode": "auto",
        "via": [],
        "slack_pct": 8,
    }


def test_cli(tmp_path: Path) -> None:
    request = tmp_path / "request.json"
    request.write_text(
        json.dumps({"project_dir": str(tmp_path), "action": "connect", "patch": WIRE})
    )
    output = subprocess.check_output(
        [
            sys.executable,
            "-m",
            "eng_core.adapters.wiring_cli",
            "--request",
            str(request),
        ]
    )
    assert json.loads(output)["document"] == yaml.safe_load(
        (tmp_path / DEFAULT).read_bytes()
    )
