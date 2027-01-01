"""Physical solver boundary, downstream electrical calculations and workshop sheets."""

import csv
import json
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

import pytest
from eng_core.adapters.base import AdapterContext
from eng_core.adapters.wiring_harness_adapter import WiringHarnessAdapter
from eng_core.project_files import create_project
from eng_core.service import EngineeringService
from eng_core.spine import validate_project
from eng_core.wiring_exports import export_wiring

Case = tuple[dict[str, Any], dict[str, Any]]


def _harness() -> Case:
    wire = {
        "id": "W&1",
        "from": "J1.1",
        "to": "J2.3",
        "net": "PWR<5>",
        "color": "RD",
        "awg": 22,
    }
    document = {
        "physical": {},
        "connectors": {
            "J1": {"type": "A", "terminal": "T1", "tool": "crimp, red"},
            "J2": {"type": "A", "terminal": "T2", "strip_mm": 4},
        },
        "wires": [{**wire, "length_m": 0.01, "voltage_v": 1, "current_a": 1}],
    }
    issue = {"code": "collision", "message": "Hits bracket", "point": [0, 0, 500]}
    physical = {
        "routes": [
            {
                **wire,
                "points": [[0, 0, 0], [0, 0, 900]],
                "diameter_mm": 2,
                "length_mm": 900,
                "cut_mm": 1000,
                "issues": [issue],
            }
        ],
        "issues": [{**issue, "wire": wire["id"]}],
        "ports": {},
        "obstacles": [],
        "unchecked": ["mating fit"],
        "steps": [{"wire": wire["id"], "text": "Pass through clip"}],
    }
    return document, physical


def test_export_wiring(tmp_path: Path) -> None:
    directory = tmp_path / "export"
    paths = export_wiring(*_harness(), directory)
    assert len(set(paths)) == 7
    assert set(paths) == set(directory.iterdir())

    def rows(filename: str) -> list[dict[str, str]]:
        with (directory / filename).open(encoding="utf-8", newline="") as stream:
            return list(csv.DictReader(stream))

    assert rows("cut-list.csv")[0]["cut_mm"] == "1000"
    ends = rows("terminations.csv")
    assert [end["terminal"] for end in ends] == ["T1", "T2"]
    assert ends[0]["tool"] == "crimp, red"
    assert ends[1]["strip_mm"] == "4"
    assert rows("harness-bom.csv")[0]["quantity"] == "2"
    assert len(rows("labels.csv")) == 2
    assert rows("continuity.csv")[0]["to"] == "J2.3"
    text = "".join(ET.parse(directory / "harness-drawing.svg").getroot().itertext())
    assert "PWR<5>" in text and "900.00 mm" in text and "cut 1000 mm" in text
    plan = (directory / "installation.md").read_text()
    assert all(s in plan for s in ("collision", "mating fit", "Pass through clip"))


def test_adapter_uses_cut_for_drop_and_reports_physical(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    document, physical = _harness()

    def solve(spec: dict[str, Any]) -> dict[str, Any]:
        assert spec == document
        return physical

    monkeypatch.setattr("eng_core.physical_wiring.solve_physical", solve)
    project = tmp_path / "test"
    create_project(project, "Harness", "Physical test")
    spine, _ = validate_project(project)
    assert spine is not None
    run = project / "runs/test"
    result = WiringHarnessAdapter().run(
        AdapterContext(
            project_dir=project,
            run_dir=run,
            spine=spine,
            build=None,
            parameters={"harness_content": document},
        )
    )
    assert result.metrics["total_wire_length"].value == 1
    assert result.metrics["voltage_drop_violations"].value == 1
    assert result.metrics["physical_errors"].value == 1
    assert result.metrics["harness_errors"].value == 2
    assert result.metadata["verification_status"] == "fail"
    assert len(result.artifacts) == 10
    report = json.loads((run / "harness-report.json").read_text())
    assert report["wires"][0]["status"] == "fail"
    assert report["physical"] == physical
    assert report["diagnostics_by_type"]["collision"] == 1
    with EngineeringService(project) as service:
        assert service.inspect_electronics()["wiring"]["physical"] == physical
