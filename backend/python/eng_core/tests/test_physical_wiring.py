"""End-to-end screening on the same physical fixture used by the viewer."""

import json
from pathlib import Path
from typing import Any

import yaml
from eng_core.adapters.base import AdapterContext
from eng_core.adapters.wiring_harness_adapter import WiringHarnessAdapter
from eng_core.physical_wiring import solve_physical
from eng_core.project_files import create_project
from eng_core.spine import validate_project


def demo() -> dict[str, Any]:
    source = (
        Path(__file__).resolve().parents[4]
        / "projects/wiring_demo/electronics/harness.yaml"
    )
    return dict(yaml.safe_load(source.read_bytes()))


def test_screening_and_cut_schedule(tmp_path: Path) -> None:
    project = tmp_path / "bench"
    create_project(project, "Bench", "Harness test")
    spine, _ = validate_project(project)
    assert spine is not None
    run = project / "runs" / "demo"
    WiringHarnessAdapter().run(
        AdapterContext(
            project_dir=project,
            run_dir=run,
            spine=spine,
            build=None,
            parameters={"harness_content": demo()},
        )
    )
    report = json.loads((run / "harness-report.json").read_text())
    physical = report["physical"]
    assert not physical["issues"]
    assert len(physical["steps"]) == 6
    for wire, route in zip(report["wires"], physical["routes"], strict=True):
        assert wire["length_m"] == route["cut_mm"] / 1000
        assert wire["awg"] == route["awg"]
    assert report["wires"][0]["awg"] == 18
    assert physical["routes"][0]["points"][0] == [35, 43, 20]
    assert physical["routes"][0]["bundle"] == "feed"
    assert physical["routes"][4]["motion"][0]["margin_mm"] == 2
    assert (run / "cut-list.csv").is_file()


def test_screening_catches_bad_routes_and_motion() -> None:
    doc = demo()
    doc["wires"][0]["route"] = {"mode": "explicit", "via": []}
    spec = doc["physical"]
    spec["features"]["C1"]["bore_mm"] = 1
    spec["motion_samples"][0]["ports"]["SW.A"]["position_mm"][1] = 119
    spec["ports"]["BAT.N"]["net"] = "VIN"
    del spec["ports"]["M.B"]
    codes = {(i["wire"], i["code"]) for i in solve_physical(doc)["issues"]}
    assert {
        ("P", "clearance"),
        ("N", "clip_capacity"),
        ("S", "motion"),
        ("N", "pin_net"),
        ("MB", "missing_anchor"),
    } <= codes


def test_rotation_and_guide_miss() -> None:
    doc = demo()
    spec = doc["physical"]
    spec["frames"]["battery"]["rotation_deg"] = [0, 0, 90]
    spec["features"]["C1"].pop("direction")
    spec["features"]["C1"]["bore_mm"] = (
        5.0  # fits both jackets, but not the rounded corner
    )
    result = solve_physical(doc)
    assert result["ports"]["BAT.P"]["position_mm"] == [37, 45, 20]
    assert any(i["code"] == "guide_miss" for i in result["issues"])
