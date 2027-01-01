import json
from pathlib import Path

import pytest
from eng_core.wiring_import import import_geometry


def test_no_imports_is_independent_copy(tmp_path: Path) -> None:
    source = {"physical": {"ports": {}}}
    copy = import_geometry(source, tmp_path / "missing")
    assert copy == source
    assert copy["physical"]["ports"] is not source["physical"]["ports"]


def test_board_and_assembly(tmp_path: Path) -> None:
    (tmp_path / "board.kicad_pcb").write_text("""(kicad_pcb
      (net 1 "V CC")
      (footprint "C" (property "Reference" "J1") (at 10 20 90)
        (pad "1" smd rect (at 1 2 90) (net 1))
        (pad "2" smd rect (at 0 0))
        (pad "" np_thru_hole circle (at 3 0)))
      (footprint "D" (fp_text reference "P1") (layer "B.Cu") (at 1 1)
        (pad "A" smd rect (at 1 2) (net "/GND"))
        (pad "A" smd rect (at 2 2) (net "/GND")))
      (footprint "E" (property "Reference" "R1") (at 0 0)
        (pad "1" smd rect (at 0 0))))""")
    (tmp_path / "parts.json").write_text(
        json.dumps(
            {"parts": [{"id": "wall", "bbox": {"min": [0, 0, 0], "max": [1, 2, 3]}}]}
        )
    )
    source = {
        "physical": {
            "imports": [
                {
                    "pcb": "board.kicad_pcb",
                    "refs": ["J1", "P1"],
                    "offset_mm": [1, -1, 3],
                },
                {"assembly": "parts.json", "offset_mm": [2, 1, 0]},
            ],
            "ports": {"J1.2": {"position_mm": [7, 8, 9]}},
            "obstacles": [{"id": "old"}],
        }
    }
    physical = import_geometry(source, tmp_path)["physical"]
    assert physical["ports"] == {
        "J1.1": {"position_mm": [13, 18, 3], "direction": [0, 0, 1], "net": "V CC"},
        "P1.A": {"position_mm": [3, 2, 3], "direction": [0, 0, -1], "net": "/GND"},
        "J1.2": {"position_mm": [7, 8, 9]},
    }
    assert physical["obstacles"] == [
        {"id": "old"},
        {"id": "wall", "min": [2, 1, 0], "max": [3, 3, 3]},
    ]
    assert len(source["physical"]["ports"]) == len(source["physical"]["obstacles"]) == 1


@pytest.mark.parametrize(
    "data",
    [
        {
            "measure": {
                "bodies": [
                    {"name": "case", "bbox": {"min": [0, 0, 0], "max": [10, 20, 30]}}
                ]
            }
        },
        {"length_unit": "m", "bounds": {"min": [0, 0, 0], "max": [0.01, 0.02, 0.03]}},
        {"length_unit": "cm", "bounds": {"x": [0, 1], "y": [0, 2], "z": [0, 3]}},
    ],
)
def test_cad_formats(tmp_path: Path, data: dict) -> None:
    (tmp_path / "case.json").write_text(json.dumps(data))
    result = import_geometry(
        {"physical": {"imports": [{"assembly": "case.json"}]}}, tmp_path
    )
    assert result["physical"]["obstacles"] == [
        {"id": "case", "min": [0, 0, 0], "max": [10, 20, 30]}
    ]


def test_project_confinement(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    external = tmp_path / "outside.kicad_pcb"
    external.write_text("(kicad_pcb)")
    (root / "link.kicad_pcb").symlink_to(external)
    for name in (str(external), "../outside.kicad_pcb", "link.kicad_pcb"):
        with pytest.raises(ValueError):
            import_geometry({"physical": {"imports": [{"pcb": name}]}}, root)


@pytest.mark.parametrize("value", [-1, float("nan"), float("inf"), "1"])
def test_invalid_bounds(tmp_path: Path, value: object) -> None:
    (tmp_path / "bad.json").write_text(
        json.dumps({"bounds": {"min": [0, 0, 0], "max": [value, 2, 3]}})
    )
    with pytest.raises(ValueError):
        import_geometry({"physical": {"imports": [{"assembly": "bad.json"}]}}, tmp_path)
