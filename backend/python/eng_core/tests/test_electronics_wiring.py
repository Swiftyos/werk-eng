"""End-to-end tests for Priorities 1-4: project file writes, KiCad staging, semantic EDA, wiring harnesses, and cross-domain bridges."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from eng_core.adapters.base import AdapterContext
from eng_core.adapters.kicad_adapter import stage_kicad_project_companions
from eng_core.adapters.spice_adapter import parse_spice_operating_point
from eng_core.adapters.wiring_harness_adapter import WiringHarnessAdapter
from eng_core.eda import build_electronics, eda_edit, eda_inspect
from eng_core.hardware.traveler import generate_traveler
from eng_core.project_files import create_project, write_project_file
from eng_core.service import EngineeringService
from eng_core.spine import validate_project
from eng_core.workshop import validate_workshop

REPO_ROOT = Path(__file__).resolve().parents[3]
STARTER_LAB = REPO_ROOT / "examples" / "workshops" / "starter-lab.yaml"


def _bootstrap(tmp_path: Path) -> Path:
    proj = tmp_path / "elec_proj"
    create_project(proj, "Electronics Demo", "Test electronics & wiring project")
    return proj


def test_write_project_file_and_kicad_companion_staging(tmp_path: Path) -> None:
    proj = _bootstrap(tmp_path)

    # Write electronics, wiring, and sim files atomically with SHA-256 checks
    w1 = write_project_file(proj, "electronics/sym-lib-table", "(sym_lib_table)\n")
    assert w1["created"] is True
    w2 = write_project_file(
        proj,
        "electronics/sym-lib-table",
        "(sym_lib_table (version 7))\n",
        expected_sha256=w1["sha256"],
    )
    assert w2["created"] is False

    write_project_file(proj, "electronics/board.kicad_sch", "(kicad_sch)\n")
    write_project_file(proj, "electronics/sub/power.kicad_sch", "(kicad_sch)\n")
    write_project_file(proj, "electronics/board.kicad_dru", "(version 1)\n")
    write_project_file(proj, "electronics/local.kicad_sym", "(kicad_symbol_lib)\n")
    write_project_file(proj, "electronics/custom.pretty/U1.kicad_mod", "(footprint U1)\n")
    (proj / "electronics/models.3dshapes").mkdir(parents=True)
    (proj / "electronics/models.3dshapes/u1.step").write_text("ISO-10303-21;\n", encoding="utf-8")

    with pytest.raises(ValueError, match="traversal"):
        write_project_file(proj, "electronics/../escape.cir", "* bad\n")
    with pytest.raises(ValueError, match="allowed only below"):
        write_project_file(proj, "random/file.cir", "* bad\n")

    staged: dict[str, str | bytes] = {}
    stage_kicad_project_companions(
        proj / "electronics/board.kicad_sch",
        proj,
        staged,
        include_sibling_schematics=True,
    )
    assert "sym-lib-table" in staged
    assert "sub/power.kicad_sch" in staged
    assert "board.kicad_dru" in staged
    assert "local.kicad_sym" in staged
    assert "custom.pretty/U1.kicad_mod" in staged
    assert "models.3dshapes/u1.step" in staged


def test_build_electronics_eda_inspect_and_eda_edit(tmp_path: Path) -> None:
    proj = _bootstrap(tmp_path)
    spec_yaml = """
name: sensor_node
board:
  width_mm: 60
  height_mm: 40
  layers: 4
  mounting_holes:
    - { ref: H1, x_mm: 4, y_mm: 4, drill_mm: 3.2 }
    - { ref: H2, x_mm: 56, y_mm: 36, drill_mm: 3.2 }
  keepout_zones:
    - { name: ant_keepout, x_min_mm: 45, y_min_mm: 0, x_max_mm: 60, y_max_mm: 15 }
components:
  - { ref: R1, value: 10k, footprint: Resistor_SMD:R_0603_1608Metric, lib_id: Device:R, pins: ["1", "2"], x_mm: 20, y_mm: 15 }
  - { ref: J1, value: JST-XH-3, footprint: Connector_JST:JST_XH_B3B-XH-A, lib_id: Connector:Conn_01x03, pins: ["1", "2", "3"], x_mm: 10, y_mm: 20 }
  - { ref: J2, value: JST-XH-3, footprint: Connector_JST:JST_XH_B3B-XH-A, lib_id: Connector:Conn_01x03, pins: ["1", "2", "3"], x_mm: 50, y_mm: 20 }
nets:
  5V: ["J1.1", "J2.1", "R1.1"]
  GND: ["J1.2", "J2.2"]
  SIG: ["J1.3", "J2.3", "R1.2"]
"""
    write_project_file(proj, "electronics/sensor_spec.yaml", spec_yaml)
    built = build_electronics(proj, "electronics/sensor_spec.yaml")
    assert built["component_count"] == 3
    assert built["net_count"] == 3
    assert (proj / "electronics/sensor_node.kicad_sch").is_file()
    assert (proj / "electronics/sensor_node.kicad_pcb").is_file()
    assert (proj / "electronics/sensor_node.cir").is_file()
    assert (proj / "electronics/sensor_node-bom.csv").is_file()

    inspected = eda_inspect(
        proj,
        schematic="electronics/sensor_node.kicad_sch",
        pcb="electronics/sensor_node.kicad_pcb",
    )
    assert inspected["schematic"]["component_count"] == 3
    assert inspected["schematic"]["connectors"]["J1"]["pins"]["1"] == "5V"
    assert inspected["pcb"]["layer_count"] == 4
    assert inspected["pcb"]["outline_mm"]["width_mm"] == 60.0
    assert len(inspected["pcb"]["mounting_holes"]) == 2
    assert inspected["pcb"]["keepout_zone_count"] == 1

    edited = eda_edit(
        proj,
        "electronics/sensor_node.kicad_pcb",
        [
            {"op": "set_board_outline", "width_mm": 65, "height_mm": 45},
            {"op": "place_footprint", "ref": "R1", "x_mm": 30, "y_mm": 22, "rotation_deg": 90},
            {"op": "add_mounting_hole", "ref": "H3", "x_mm: ": 0, "x_mm": 4, "y_mm": 41, "drill_mm": 3.2},
            {"op": "add_keepout_zone", "name": "hv_slot", "x_min_mm": 0, "y_min_mm": 0, "x_max_mm": 5, "y_max_mm": 5},
            {"op": "add_design_rule", "name": "rf_50ohm", "condition": "A.NetName == 'SIG'", "constraint": "(track_width (min 0.3mm))"},
        ],
    )
    assert edited["summary"]["outline_mm"]["width_mm"] == 65.0
    assert edited["summary"]["keepout_zone_count"] == 2
    assert len(edited["summary"]["mounting_holes"]) == 3
    r1 = next(fp for fp in edited["summary"]["footprints"] if fp["ref"] == "R1")
    assert r1["pos_mm"] == {"x": 30.0, "y": 22.0}
    assert r1["rotation_deg"] == 90.0
    assert (proj / "electronics/sensor_node.kicad_dru").is_file()


def test_wiring_harness_pass_and_pinout_ampacity_failures(tmp_path: Path) -> None:
    proj = _bootstrap(tmp_path)
    spec_yaml = """
name: link_board
components:
  - { ref: J1, value: JST-XH-2, lib_id: Connector:Conn_01x02, pins: ["1", "2"] }
  - { ref: J2, value: JST-XH-2, lib_id: Connector:Conn_01x02, pins: ["1", "2"] }
nets:
  5V: ["J1.1", "J2.1"]
  GND: ["J1.2", "J2.2"]
"""
    write_project_file(proj, "electronics/link_spec.yaml", spec_yaml)
    build_electronics(proj, "electronics/link_spec.yaml")

    good_harness = """
connectors:
  J1: { type: JST-XH, pincount: 2, pinlabels: [5V, GND] }
  J2: { type: JST-XH, pincount: 2, pinlabels: [5V, GND] }
cables:
  W1: { gauge: 22 AWG, length: 0.3 m, colors: [RD, BK], current_a: 1.0, voltage_v: 5.0 }
connections:
  - - J1: [1-2]
    - W1: [1-2]
    - J2: [1-2]
"""
    write_project_file(proj, "wiring/good.yaml", good_harness)
    spine, _ = validate_project(proj)
    assert spine is not None
    ws, _ = validate_workshop(STARTER_LAB)

    ctx_good = AdapterContext(
        project_dir=proj,
        run_dir=proj / "runs/harness_good",
        spine=spine,
        build=None,
        parameters={
            "harness": "wiring/good.yaml",
            "schematic": "electronics/link_board.kicad_sch",
        },
        workshop=ws,
    )
    res_good = WiringHarnessAdapter().run(ctx_good)
    assert res_good.metrics["wire_count"].value == 2
    assert res_good.metrics["harness_errors"].value == 0
    assert (proj / "runs/harness_good/wiring.csv").is_file()
    assert (proj / "runs/harness_good/harness.svg").is_file()

    # Bad harness: pin-1 reversal (5V -> GND) + ampacity & voltage drop exceeded (28 AWG at 5 A)
    bad_harness = """
connectors:
  J1: { type: JST-XH, pincount: 2, pinlabels: [5V, GND] }
  J2: { type: JST-XH, pincount: 2, pinlabels: [5V, GND] }
cables:
  W1: { gauge: 28 AWG, length: 2.0 m, colors: [RD, BK], current_a: 5.0, voltage_v: 5.0 }
connections:
  - - J1: [1, 2]
    - W1: [1, 2]
    - J2: [2, 1]
"""
    ctx_bad = AdapterContext(
        project_dir=proj,
        run_dir=proj / "runs/harness_bad",
        spine=spine,
        build=None,
        parameters={
            "harness_content": bad_harness,
            "schematic": "electronics/link_board.kicad_sch",
        },
    )
    res_bad = WiringHarnessAdapter().run(ctx_bad)
    assert res_bad.metrics["ampacity_violations"].value == 2
    assert res_bad.metrics["voltage_drop_violations"].value == 2
    assert res_bad.metrics["pinout_mismatches"].value == 2
    by_type = res_bad.metadata["diagnostics_by_type"]
    assert by_type["ampacity_exceeded"] == 2
    assert by_type["voltage_drop_exceeded"] == 2
    assert by_type["net_mismatch"] == 2


def test_spice_operating_point_and_wiring_traveler_bridge(tmp_path: Path) -> None:
    op = parse_spice_operating_point(
        "v(in) = 5.0000e+00\nv(out) = 2.5000e+00\ni(v1) = -5.0000e-04\n"
    )
    assert op == {"v(in)": 5.0, "v(out)": 2.5, "i(v1)": -0.0005}

    proj = _bootstrap(tmp_path)
    write_project_file(
        proj,
        "wiring/wiring.csv",
        "id,from_pin,to_pin,wire,length,tolerance,terminal,tool,label,test\n"
        "W1.1,J1.1,J2.1,22 AWG RD,0.300 m,+/- 10 mm,,,5V,continuity < 0.5 ohm; rail 5 V\n",
    )
    spine, report = validate_project(proj)
    assert spine is not None
    ws, ws_report = validate_workshop(STARTER_LAB)
    assert ws is not None
    traveler = generate_traveler(
        spine,
        ws,
        spine_sha256=report.spine_sha256,
        workshop_sha256=ws_report.workshop_sha256,
        project_dir=proj,
    )
    req_ids = [s.requirement_id for s in traveler.steps]
    assert "wiring.continuity.W1.1" in req_ids
    assert "wiring.rail.W1.1" in req_ids

    # Also verify EngineeringService end-to-end orchestration
    with EngineeringService(proj) as svc:
        run_res = svc.run(
            "wiring_harness",
            parameters={
                "harness_content": {
                    "wires": [
                        {
                            "id": "W1",
                            "from": "J1.1",
                            "to": "J2.1",
                            "awg": 20,
                            "length_m": 0.4,
                            "current_a": 2.0,
                            "voltage_v": 12.0,
                            "label": "12V_BUS",
                        }
                    ]
                }
            },
        )
        assert run_res["status"] == "succeeded"
        assert run_res["metrics"]["harness_errors"]["value"] == 0


def test_phases_1_to_6_library_constraints_router_3d_sanity_rf_and_snapshot(tmp_path: Path) -> None:
    from eng_core.adapters.base import AdapterError
    from eng_core.adapters.rf_network_adapter import compute_receiver_cascade
    from eng_core.eda_3d_check import check_pcb_3d_sanity
    from eng_core.kicad_library import get_footprint_info, search_library
    from eng_core.router import route_pcb

    proj = _bootstrap(tmp_path)

    # Phase 2: Semantic placement constraints (edge='left'/'right', relative_to, shunt=True)
    spec = """name: constraint_rf
board:
  width_mm: 70
  height_mm: 45
  layers: 4
components:
  - { ref: J1, value: SMA-IN, footprint: Connector_Coaxial:SMA_Amphenol_132289_EdgeMount, lib_id: Connector:Conn_Coaxial, pins: ["1", "2"], edge: left }
  - { ref: C1, value: 100p, footprint: Capacitor_SMD:C_0603_1608Metric, lib_id: Device:C, pins: ["1", "2"], relative_to: { ref: J1, dx_mm: 15, dy_mm: 0 } }
  - { ref: C2, value: 28p, footprint: Capacitor_SMD:C_0603_1608Metric, lib_id: Device:C, pins: ["1", "2"], x_mm: 45, y_mm: 22.5, shunt: true }
  - { ref: J2, value: SMA-OUT, footprint: Connector_Coaxial:SMA_Amphenol_132289_EdgeMount, lib_id: Connector:Conn_Coaxial, pins: ["1", "2"], edge: right }
nets:
  RF_IN: ["J1.1", "C1.1"]
  RF_OUT: ["C1.2", "C2.1", "J2.1"]
  GND: ["J1.2", "C2.2", "J2.2"]
"""
    write_project_file(proj, "electronics/constraint_rf.yaml", spec)
    built = build_electronics(proj, "electronics/constraint_rf.yaml")
    pcb_rel = built["outputs"]["pcb"]["path"]

    # Phase 1: Library search & footprint inspection (works on project-local generated library too!)
    found = search_library(proj, "SMA_Amphenol", kind="footprint", limit=10)
    assert found["count"] >= 1
    fp_info = get_footprint_info(proj, found["results"][0]["full_id"])
    assert fp_info["pad_count"] >= 2
    assert fp_info["is_edge_mount"] is True
    assert fp_info["outward_axis"] == "+X"

    # Phase 4: 3D sanity passes cleanly on edge-constrained outward SMAs
    ok_3d = check_pcb_3d_sanity(proj, pcb_rel, max_z_mm=12.0)
    assert ok_3d["ok"] is True
    assert ok_3d["error_count"] == 0

    # Deliberately reverse J1 inward and collide C1 onto C2 -> 3D sanity catches both!
    eda_edit(
        proj,
        pcb_rel,
        [
            {"op": "place_footprint", "ref": "J1", "x_mm": 5, "y_mm": 22.5, "rotation_deg": 0},
            {"op": "place_footprint", "ref": "C1", "x_mm": 45, "y_mm": 23.2, "rotation_deg": 0},
        ],
    )
    bad_3d = check_pcb_3d_sanity(proj, pcb_rel, max_z_mm=5.0)
    assert bad_3d["ok"] is False
    assert bad_3d["diagnostics_by_type"]["edge_connector_inward"] >= 1
    assert bad_3d["diagnostics_by_type"]["component_3d_collision"] >= 1
    assert bad_3d["diagnostics_by_type"]["z_height_exceeded"] >= 1

    # Fix J1/C1 back using semantic edge constraint in eda_edit and run Phase 3 obstacle-aware router
    eda_edit(
        proj,
        pcb_rel,
        [
            {"op": "place_footprint", "ref": "J1", "edge": "left"},
            {"op": "place_footprint", "ref": "C1", "x_mm": 15, "y_mm": 22.5, "rotation_deg": 0},
        ],
    )
    routed = route_pcb(proj, pcb_rel, add_pours=True)
    assert routed["sanity_3d"]["ok"] is True
    assert "In1.Cu" in routed["pour_layers"]
    assert routed["segment_count"] >= 3

    # Phase 5: RF cascade accepts gain_db/nf_db/iip3_dbm aliases and rejects unknown keys
    cas = compute_receiver_cascade(
        {
            "stages": [
                {"name": "LNA", "gain_db": 20.0, "nf_db": 0.7, "iip3_dbm": 20.0},
                {"name": "BPF", "gain_db": -2.0, "nf_db": 2.0},
            ]
        }
    )
    assert round(cas["cascade_gain_db"], 2) == 18.0
    assert cas["cascade_noise_figure_db"] > 0.7
    with pytest.raises(AdapterError, match="unrecognized key"):
        compute_receiver_cascade({"stages": [{"name": "Bad", "bogus_key": 123}]})

    # Phase 6: Unified electronics snapshot
    with EngineeringService(proj) as svc:
        snap = svc.inspect_electronics()
        assert snap["pcb"]["layer_count"] == 4
        assert snap["sanity_3d"]["ok"] is True
