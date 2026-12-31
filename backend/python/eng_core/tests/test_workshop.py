"""Tests for portable workshop.yaml profiles, dynamic DFM/BOM/verification re-evaluation, and 3-tier hardware adapters."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml
from eng_core.hardware import (
    FabricationQueueDriver,
    HardwareApprovalError,
    HardwareDriverRegistry,
    HardwareError,
    HardwareSafetyError,
    ProgrammablePsuDriver,
    ScpiInstrumentDriver,
    SigrokLogicAnalyzerDriver,
)
from eng_core.service import EngineeringService
from eng_core.spine import validate_project
from eng_core.workshop import validate_workshop
from jsonschema import validate as jsonschema_validate

ROOT = Path(__file__).resolve().parents[3]
STARTER_LAB = ROOT / "examples" / "workshops" / "starter-lab.yaml"
COMPACT_BENCH = ROOT / "examples" / "workshops" / "compact-bench.yaml"


def _write_mechatronics_project(project_dir: Path) -> Path:
    project_dir.mkdir(parents=True, exist_ok=True)
    spine = {
        "schema_version": 1,
        "project": {
            "name": "generic_mechatronics_eval",
            "description": "Synthetic multi-subsystem spine for workshop swap testing.",
            "default_length_unit": "mm",
        },
        "root": {
            "id": "unit_system",
            "kind": "system",
            "requirements": [
                {
                    "id": "fit_check",
                    "description": "Operator verifies mating fit with calipers.",
                    "category": "interface",
                },
                {
                    "id": "can_bus_signal",
                    "description": "CAN bus communication signal at 500 kHz.",
                    "category": "interface",
                    "metric": "bus_frequency",
                    "operator": "<=",
                    "target": {"value": 500, "unit": "kHz"},
                    "metadata": {"protocol": "CAN", "channels": 2},
                },
                {
                    "id": "bus_voltage_24v",
                    "description": "Power bus stays at 24 V nominal.",
                    "category": "performance",
                    "metric": "rail_voltage",
                    "operator": "==",
                    "target": {"value": 24, "unit": "V"},
                    "tolerance": {"value": 0.5, "unit": "V"},
                },
            ],
            "children": [
                {
                    "id": "small_housing",
                    "kind": "part",
                    "parameters": {
                        "length": {"value": 180, "unit": "mm"},
                        "width": {"value": 90, "unit": "mm"},
                        "thickness": {"value": 12, "unit": "mm"},
                    },
                    "metadata": {
                        "manufacturing": {
                            "material": "PA-CF",
                            "process": "fdm",
                            "min_wall_thickness": {"value": 1.6, "unit": "mm"},
                            "min_hole_diameter": {"value": 3.4, "unit": "mm"},
                            "tolerance": {"value": 0.25, "unit": "mm"},
                        },
                        "bom": {
                            "fasteners": [
                                {"thread": "M3", "length": {"value": 10, "unit": "mm"}},
                                {"thread": "M4", "length": {"value": 12, "unit": "mm"}},
                            ],
                            "inserts": [{"thread": "M3", "kind": "heat_set"}],
                        },
                    },
                    "requirements": [
                        {
                            "id": "housing_width_check",
                            "description": "Measured width must be within 90 +/- 0.3 mm.",
                            "category": "dimensional",
                            "metric": "bounding_box.y",
                            "operator": "==",
                            "target": {"value": 90, "unit": "mm"},
                            "tolerance": {"value": 0.3, "unit": "mm"},
                        },
                        {
                            "id": "housing_span_120mm",
                            "description": "Span check at 120 mm requires >100 mm caliper.",
                            "category": "dimensional",
                            "metric": "span_x",
                            "operator": "<=",
                            "target": {"value": 120, "unit": "mm"},
                        },
                    ],
                },
                {
                    "id": "long_rail",
                    "kind": "part",
                    "parameters": {
                        "length": {"value": 320, "unit": "mm"},
                        "width": {"value": 140, "unit": "mm"},
                        "thickness": {"value": 25, "unit": "mm"},
                    },
                    "metadata": {
                        "manufacturing": {
                            "material": "PA-CF",
                            "process": "fdm",
                            "min_wall_thickness": {"value": 2.0, "unit": "mm"},
                        }
                    },
                },
                {
                    "id": "metal_mount",
                    "kind": "part",
                    "parameters": {
                        "length": {"value": 100, "unit": "mm"},
                        "width": {"value": 80, "unit": "mm"},
                        "thickness": {"value": 15, "unit": "mm"},
                    },
                    "metadata": {
                        "manufacturing": {
                            "material": "6061-T6",
                            "process": "cnc_mill",
                            "tolerance": {"value": 0.1, "unit": "mm"},
                            "quantity": 2,
                        }
                    },
                },
                {
                    "id": "controller_board",
                    "kind": "assembly",
                    "ports": [
                        {
                            "id": "power_in",
                            "kind": "electrical",
                            "direction": "input",
                            "interface": {
                                "standard": "dc.power.v1",
                                "metadata": {
                                    "max_current": {"value": 12, "unit": "A"},
                                    "voltage": {"value": 24, "unit": "V"},
                                    "connector_family": "XT60",
                                    "pin_count": 2,
                                },
                            },
                        },
                        {
                            "id": "sensor_bus",
                            "kind": "electrical",
                            "direction": "bidirectional",
                            "interface": {
                                "standard": "signal.bus.v1",
                                "metadata": {
                                    "max_current": {"value": 1.5, "unit": "A"},
                                    "voltage": {"value": 24, "unit": "V"},
                                    "connector_family": "JST-XH",
                                    "pin_count": 4,
                                },
                            },
                        },
                    ],
                    "metadata": {
                        "electronics": {
                            "board_x": {"value": 90, "unit": "mm"},
                            "board_y": {"value": 80, "unit": "mm"},
                            "min_smd_package": "0402",
                            "min_pin_pitch": {"value": 0.5, "unit": "mm"},
                            "has_qfn": True,
                            "has_bga": False,
                            "reflow_peak_temp": {"value": 245, "unit": "degC"},
                        }
                    },
                },
            ],
        },
    }
    (project_dir / "spine.yaml").write_text(
        yaml.safe_dump(spine, sort_keys=False), encoding="utf-8"
    )
    return project_dir


def test_starter_and_compact_workshops_validate_against_schema() -> None:
    schema = json.loads(
        (ROOT / "schema" / "workshop.schema.json").read_text(encoding="utf-8")
    )
    for path in (STARTER_LAB, COMPACT_BENCH):
        profile, report = validate_workshop(path)
        assert report.valid, report.issues
        assert profile is not None
        jsonschema_validate(
            instance=yaml.safe_load(path.read_text(encoding="utf-8")), schema=schema
        )

    starter, _ = validate_workshop(STARTER_LAB)
    assert starter is not None
    # Verify actuation safety invariants on starter-lab equipment.
    printer = next(m for m in starter.fabrication if m.id == "fdm_enclosed_256")
    assert printer.control is not None
    assert printer.control.actuates_hardware is True
    assert printer.control.requires_human_approval is True
    assert printer.control.safety_limits is not None
    psu = next(i for i in starter.instruments if i.id == "psu_30v_5a")
    assert psu.control is not None
    assert psu.control.actuates_hardware is True
    assert psu.control.requires_human_approval is True
    assert psu.control.safety_limits is not None


def test_workshop_schema_enforces_actuation_approval_and_limits(
    tmp_path: Path,
) -> None:
    unsafe = {
        "schema_version": 1,
        "id": "unsafe-lab",
        "name": "Unsafe",
        "instruments": [
            {
                "id": "psu_bad",
                "kind": "psu",
                "tier": "tier_a",
                "control": {
                    "driver": "serial_psu",
                    "transport": "serial",
                    "endpoint": "serial:///dev/tty0",
                    "actuates_hardware": True,
                    "requires_human_approval": False,
                },
            }
        ],
    }
    bad_path = tmp_path / "unsafe.yaml"
    bad_path.write_text(yaml.safe_dump(unsafe), encoding="utf-8")
    _, report = validate_workshop(bad_path)
    assert not report.valid

    bad_vendor = {
        "schema_version": 1,
        "id": "bad-vendor",
        "name": "Bad Vendor Tier",
        "fabrication": [
            {
                "id": "ext",
                "process": "cnc_mill",
                "ownership": "outsourced",
                "tier": "tier_b",
                "envelope": {
                    "x": {"value": 100, "unit": "mm"},
                    "y": {"value": 100, "unit": "mm"},
                    "z": {"value": 100, "unit": "mm"},
                },
            }
        ],
    }
    bad_vendor_path = tmp_path / "bad_vendor.yaml"
    bad_vendor_path.write_text(yaml.safe_dump(bad_vendor), encoding="utf-8")
    _, report_v = validate_workshop(bad_vendor_path)
    assert not report_v.valid


def test_swapping_workshop_dynamically_reevaluates_same_spine(
    tmp_path: Path,
) -> None:
    project_dir = _write_mechatronics_project(tmp_path / "project")
    service = EngineeringService(project_dir)

    starter_res = service.evaluate_workshop(STARTER_LAB)
    starter_eval = starter_res["evaluation"]
    assert starter_res["status"] == "succeeded"
    assert starter_res["workshop_sha256"]

    fab_by_node = {row["node_id"]: row for row in starter_eval["fabrication_dfm"]}
    assert fab_by_node["small_housing"]["make_vs_buy"]["strategy"] == "in_house"
    assert (
        fab_by_node["small_housing"]["make_vs_buy"]["machine_id"] == "fdm_enclosed_256"
    )

    # 320 mm rail exceeds 256 mm P1S bed -> automatic split plan with 2 pieces along X.
    rail = fab_by_node["long_rail"]
    assert rail["make_vs_buy"]["strategy"] == "in_house_split"
    assert rail["make_vs_buy"]["split_plan"]["pieces"] == 2
    assert rail["make_vs_buy"]["split_plan"]["split_axes"] == ["x"]

    # 6061-T6 CNC mount -> routed to Tier C outsourced vendor with cost & lead time.
    mount = fab_by_node["metal_mount"]
    assert mount["make_vs_buy"]["strategy"] == "outsource_tier_c"
    assert mount["make_vs_buy"]["machine_id"] == "vendor_cnc_service"
    assert mount["make_vs_buy"]["outsourced_economics"]["total_cost"] > 0
    assert mount["make_vs_buy"]["outsourced_economics"]["lead_time_days"] == 6.0

    # Electronics board (90x80 mm, 0402, QFN) fits 100x100 hotplate & hot air.
    elec_starter = {row["node_id"]: row for row in starter_eval["electronics_dfm"]}
    assert elec_starter["controller_board"]["feasible_in_house"] is True

    # BOM stock matches all fasteners, inserts, silicone wire, XT60, and JST-XH with crimper.
    assert starter_eval["bom_selection"]["missing_count"] == 0
    assert starter_eval["bom_selection"]["in_stock_count"] >= 6

    # Verification plan covers CAN, 24V, 120mm, 90mm, and manual fit with zero capability gaps.
    assert starter_eval["summary"]["verification_gaps"] == 0

    # Now swap ONLY workshop.yaml to compact-bench.yaml on the EXACT SAME spine.yaml!
    compact_res = service.evaluate_workshop(COMPACT_BENCH)
    compact_eval = compact_res["evaluation"]
    assert compact_res["workshop_sha256"] != starter_res["workshop_sha256"]

    compact_fab = {row["node_id"]: row for row in compact_eval["fabrication_dfm"]}
    assert compact_fab["small_housing"]["make_vs_buy"]["strategy"] == "unfeasible"
    assert compact_fab["metal_mount"]["make_vs_buy"]["strategy"] == "unfeasible"

    compact_elec = {row["node_id"]: row for row in compact_eval["electronics_dfm"]}
    assert compact_elec["controller_board"]["feasible_in_house"] is False
    assert any(
        "reflow_hotplate_area" in issue
        for issue in compact_elec["controller_board"]["issues"]
    )
    assert any("0402" in issue for issue in compact_elec["controller_board"]["issues"])
    assert any("QFN" in issue for issue in compact_elec["controller_board"]["issues"])

    assert compact_eval["bom_selection"]["missing_count"] >= 4
    assert compact_eval["summary"]["verification_gaps"] >= 3


def test_electronics_hotplate_and_bga_limits(tmp_path: Path) -> None:
    project_dir = _write_mechatronics_project(tmp_path / "project_elec")
    service = EngineeringService(project_dir)
    service.update_node(
        "controller_board",
        {
            "metadata": {
                "electronics": {
                    "board_x": {"value": 115, "unit": "mm"},
                    "board_y": {"value": 105, "unit": "mm"},
                    "has_bga": True,
                }
            }
        },
    )
    res = service.evaluate_workshop(STARTER_LAB)
    elec = res["evaluation"]["electronics_dfm"][0]
    assert elec["feasible_in_house"] is False
    assert any("100x100" in issue for issue in elec["issues"])
    assert any("BGA" in issue for issue in elec["issues"])


class _MockLineTransport:
    def __init__(self, responses: dict[str, str]) -> None:
        self.responses = responses
        self.calls: list[tuple[str, str]] = []

    def query(self, endpoint: str, command: str, timeout_s: float = 5.0) -> str:
        self.calls.append((endpoint, command))
        if command in self.responses:
            return self.responses[command]
        return "OK"


def test_tier_a_drivers_enforce_human_approval_and_safety_limits(
    tmp_path: Path,
) -> None:
    project_dir = _write_mechatronics_project(tmp_path / "project_hw")
    scpi_transport = _MockLineTransport(
        {"*IDN?": "SCOPE,4CH,12BIT", ":MEAS:ITEM? VPP,CHAN1": "3.312"}
    )
    psu_transport = _MockLineTransport(
        {"STATUS?": "0x00", "VOUT1?": "12.01", "IOUT1?": "0.45"}
    )
    subprocess_calls: list[list[str]] = []

    def fake_runner(
        command: list[str], cwd: Path, timeout_s: float
    ) -> tuple[int, str, str]:
        subprocess_calls.append(command)
        if "-o" in command:
            out_path = Path(command[command.index("-o") + 1])
            out_path.write_bytes(b"MOCK-SR-CAPTURE")
        if "--export-3mf" in command:
            out_path = Path(command[command.index("--export-3mf") + 1])
            out_path.write_text("; mock gcode/3mf\n", encoding="utf-8")
        return 0, "ok", ""

    hw_registry = HardwareDriverRegistry()
    hw_registry.register(ScpiInstrumentDriver(transport=scpi_transport))
    hw_registry.register(ProgrammablePsuDriver(transport=psu_transport))
    hw_registry.register(SigrokLogicAnalyzerDriver(runner=fake_runner))
    hw_registry.register(FabricationQueueDriver(runner=fake_runner))

    service = EngineeringService(project_dir, hardware_registry=hw_registry)

    # 1. Read-only SCPI scope measurement runs without human approval.
    scope_res = service.execute_hardware(
        STARTER_LAB,
        "scope_4ch_12bit",
        "measure_channel",
        parameters={"channel": 1, "measurement": "VPP", "unit": "V"},
    )
    assert scope_res["status"] == "succeeded"
    assert scope_res["actuates_hardware"] is False
    assert scope_res["metrics"]["scope.ch1.vpp"]["value"] == pytest.approx(3.312)
    scope_run = service.get_run(scope_res["run_id"])
    assert scope_run["run_type"] == "hardware"
    assert scope_run["workshop_sha256"]

    # 2. Programmable PSU: read_status succeeds without approval.
    psu_read = service.execute_hardware(STARTER_LAB, "psu_30v_5a", "read_status")
    assert psu_read["actuates_hardware"] is False
    assert psu_read["metrics"]["psu.voltage"]["value"] == pytest.approx(12.01)

    # 3. Programmable PSU actuation WITHOUT approval fails closed and never touches transport!
    calls_before = len(psu_transport.calls)
    with pytest.raises(HardwareApprovalError):
        service.execute_hardware(
            STARTER_LAB,
            "psu_30v_5a",
            "enable_output",
            parameters={
                "voltage": {"value": 12, "unit": "V"},
                "current": {"value": 1.5, "unit": "A"},
            },
        )
    assert len(psu_transport.calls) == calls_before

    # 4. Programmable PSU actuation WITH approval exceeding safety limit (35 V > 30 V) fails closed!
    approval = {
        "approved": True,
        "approver": "lab-operator",
        "reason": "Bench bring-up",
    }
    with pytest.raises(HardwareSafetyError):
        service.execute_hardware(
            STARTER_LAB,
            "psu_30v_5a",
            "enable_output",
            parameters={
                "voltage": {"value": 35, "unit": "V"},
                "current": {"value": 1.0, "unit": "A"},
            },
            approval=approval,
        )
    assert len(psu_transport.calls) == calls_before

    # 5. Programmable PSU actuation WITH approval AND within limits succeeds & logs approver!
    psu_on = service.execute_hardware(
        STARTER_LAB,
        "psu_30v_5a",
        "enable_output",
        parameters={
            "voltage": {"value": 12, "unit": "V"},
            "current": {"value": 1.5, "unit": "A"},
        },
        approval=approval,
    )
    assert psu_on["actuates_hardware"] is True
    assert psu_on["status"] == "succeeded"
    assert (
        service.get_run(psu_on["run_id"])["metadata"]["approved_by"] == "lab-operator"
    )

    # 6. Passive sigrok-cli logic capture runs without approval; rejects >8 channels.
    la_res = service.execute_hardware(
        STARTER_LAB,
        "logic_8ch_usb",
        "decode",
        parameters={
            "channels": ["D0", "D1"],
            "sample_rate": {"value": 8, "unit": "MHz"},
            "protocol": "CAN",
        },
    )
    assert la_res["status"] == "succeeded"
    assert la_res["actuates_hardware"] is False
    with pytest.raises(HardwareError):
        service.execute_hardware(
            STARTER_LAB,
            "logic_8ch_usb",
            "capture",
            parameters={"channels": [f"D{i}" for i in range(9)]},
        )

    # 7. Fabrication queue: slice runs without approval; start_print requires approval + safety limits!
    (project_dir / "artifacts").mkdir(exist_ok=True)
    (project_dir / "artifacts" / "part.step").write_text(
        "ISO-10303-21;", encoding="utf-8"
    )
    slice_res = service.execute_hardware(
        STARTER_LAB,
        "fdm_enclosed_256",
        "slice",
        parameters={"input_artifact": "artifacts/part.step"},
    )
    assert slice_res["status"] == "succeeded"
    assert slice_res["actuates_hardware"] is False

    job_artifact = next(
        a["path"] for a in slice_res["artifacts"] if a["role"] == "fabrication-gcode"
    )
    with pytest.raises(HardwareApprovalError):
        service.execute_hardware(
            STARTER_LAB,
            "fdm_enclosed_256",
            "start_print",
            parameters={
                "job_file": job_artifact,
                "temperature": {"value": 270, "unit": "degC"},
            },
        )
    # Missing interlock confirmation fails closed even with approval.
    with pytest.raises(HardwareSafetyError):
        service.execute_hardware(
            STARTER_LAB,
            "fdm_enclosed_256",
            "start_print",
            parameters={
                "job_file": job_artifact,
                "temperature": {"value": 270, "unit": "degC"},
            },
            approval=approval,
        )
    # Exceeding max nozzle temperature safety limit fails closed.
    with pytest.raises(HardwareSafetyError):
        service.execute_hardware(
            STARTER_LAB,
            "fdm_enclosed_256",
            "start_print",
            parameters={
                "job_file": job_artifact,
                "temperature": {"value": 340, "unit": "degC"},
                "interlock_confirmed": True,
            },
            approval=approval,
        )
    print_res = service.execute_hardware(
        STARTER_LAB,
        "fdm_enclosed_256",
        "start_print",
        parameters={
            "job_file": job_artifact,
            "temperature": {"value": 270, "unit": "degC"},
            "interlock_confirmed": True,
        },
        approval=approval,
    )
    assert print_res["status"] == "succeeded"
    assert print_res["actuates_hardware"] is True


def test_tier_b_traveler_generation_and_provenance_ingestion(
    tmp_path: Path,
) -> None:
    project_dir = _write_mechatronics_project(tmp_path / "project_traveler")
    service = EngineeringService(project_dir)

    generated = service.generate_traveler(STARTER_LAB)
    traveler = generated["traveler"]
    traveler_schema = json.loads(
        (ROOT / "schema" / "traveler.schema.json").read_text(encoding="utf-8")
    )
    jsonschema_validate(instance=traveler, schema=traveler_schema)
    assert len(traveler["steps"]) >= 4

    by_req = {step["requirement_id"]: step for step in traveler["steps"]}
    assert by_req["housing_width_check"]["instrument_id"] == "calipers_150mm"
    assert by_req["bus_voltage_24v"]["instrument_id"] == "dmm_bench"

    readings = [
        {
            "step_id": by_req["fit_check"]["step_id"],
            "passed_manual_check": True,
            "notes": "Clean slip fit",
        },
        {
            "step_id": by_req["housing_width_check"]["step_id"],
            "value": {"value": 90.05, "unit": "mm"},
        },
        {
            "step_id": by_req["housing_span_120mm"]["step_id"],
            "value": {"value": 119.4, "unit": "mm"},
        },
        {
            "step_id": by_req["bus_voltage_24v"]["step_id"],
            "value": {"value": 24.1, "unit": "V"},
        },
        {
            "step_id": by_req["can_bus_signal"]["step_id"],
            "value": {"value": 500, "unit": "kHz"},
        },
    ]
    ingested = service.ingest_traveler_readings(
        traveler["traveler_id"], readings, workshop_path=STARTER_LAB
    )
    assert ingested["status"] == "succeeded"
    assert ingested["verification_status"] == "pass"

    # Provenance must now live on the nodes in spine.yaml AND remain valid and fresh!
    spine, report = validate_project(project_dir)
    assert report.valid, report.issues
    assert spine is not None
    housing = next(c for c in spine.root.children if c.id == "small_housing")
    assert housing.verification.status.value == "pass"
    assert housing.verification.last_run_id == ingested["run_id"]
    assert any("traveler-readings.json" in p for p in housing.verification.evidence)
    assert service.inspect()["stale"] is False

    # Out-of-range caliper reading (180 mm > 150 mm caliper max) must record ERROR, not pass!
    bad = service.ingest_traveler_readings(
        traveler["traveler_id"],
        [
            {
                "step_id": by_req["housing_width_check"]["step_id"],
                "value": {"value": 180.0, "unit": "mm"},
            }
        ],
        workshop_path=STARTER_LAB,
        update_spine=False,
    )
    width_res = next(
        r
        for r in bad["requirement_results"]
        if r["requirement_id"] == "housing_width_check"
    )
    assert width_res["status"] == "error"
    assert "outside instrument range" in width_res["message"]

    # Mutating a design parameter marks the measurement run stale!
    service.update_node(
        "small_housing", {"parameters": {"width": {"value": 95, "unit": "mm"}}}
    )
    assert service.inspect()["stale"] is True


def test_hardware_driver_safety_and_traveler_error_messages(tmp_path: Path) -> None:
    from eng_core.hardware.base import (
        HardwareExecutionContext,
        HumanApproval,
        enforce_actuation_guard,
        validate_safety_limits,
    )
    from eng_core.hardware.drivers import TcpScpiTransport, _default_subprocess
    from eng_core.hardware.traveler import (
        MeasurementTraveler,
        TravelerReading,
        TravelerStep,
        evaluate_traveler_readings,
    )
    from eng_core.models import Quantity, Vector3
    from eng_core.workshop import (
        EquipmentControl,
        FabricationCapability,
        HardwareTier,
        InstrumentCapability,
        SafetyLimits,
        WorkshopProfile,
    )

    # TcpScpiTransport wraps bad port, non-ASCII command, and socket errors
    transport = TcpScpiTransport()
    with pytest.raises(HardwareError, match="Invalid TCP port"):
        transport.query("tcp://127.0.0.1:notaport", "*IDN?")
    with pytest.raises(HardwareError, match="non-ASCII"):
        transport.query("tcp://127.0.0.1:5555", "MEAS:µV?")
    with pytest.raises(HardwareError, match=r"timeout=0.05s"):
        transport.query("tcp://127.0.0.1:1", "*IDN?", timeout_s=0.05)

    # _default_subprocess wraps missing binary cleanly
    with pytest.raises(HardwareError, match="was not found on PATH"):
        _default_subprocess(["nonexistent_hw_cli_xyz_999"], tmp_path, 5.0)

    # Safety limits wrap invalid Pint units and include equipment/config paths
    limits = SafetyLimits(
        max_voltage=Quantity(value=12.0, unit="V"),
        allowed_endpoints=["tcp://127.0.0.1:5555"],
    )
    with pytest.raises(HardwareSafetyError, match="Invalid 'voltage' parameter"):
        validate_safety_limits(
            limits,
            {"voltage": {"value": 5.0, "unit": "kg"}},
            endpoint="tcp://127.0.0.1:5555",
            equipment_id="bench_psu",
        )
    with pytest.raises(HardwareSafetyError, match="allowed_endpoints") as exc_ep:
        validate_safety_limits(
            limits,
            {},
            endpoint="tcp://10.0.0.9:5555",
            equipment_id="bench_psu",
        )
    assert "bench_psu" in str(exc_ep.value)
    assert "control.safety_limits.allowed_endpoints" in str(exc_ep.value)

    with pytest.raises(HardwareApprovalError, match="bench_psu"):
        enforce_actuation_guard(
            EquipmentControl(
                driver="serial_psu",
                endpoint="tcp://127.0.0.1:5555",
                requires_human_approval=True,
                safety_limits=limits,
            ),
            True,
            {},
            approval=None,
            equipment_id="bench_psu",
        )

    ws = WorkshopProfile(id="test_ws", name="Test WS")
    psu_eq = InstrumentCapability(
        id="psu1",
        kind="psu",
        label="Bench PSU",
        tier=HardwareTier.TIER_A,
        control=EquipmentControl(
            driver="serial_psu",
            endpoint="serial:///dev/null",
            requires_human_approval=True,
            safety_limits=limits,
        ),
    )

    class BadReadbackTransport:
        def query(self, endpoint: str, command: str, timeout_s: float = 5.0) -> str:
            return "ERR_NO_DATA"

    psu_driver = ProgrammablePsuDriver(transport=BadReadbackTransport())
    with pytest.raises(HardwareError, match="Malformed PSU readback"):
        psu_driver.execute(
            HardwareExecutionContext(
                project_dir=tmp_path,
                run_dir=tmp_path / "run_psu",
                workshop=ws,
                workshop_sha256="abc",
                equipment=psu_eq,
                operation="read_status",
            )
        )
    with pytest.raises(HardwareError, match="valid operations:"):
        psu_driver.execute(
            HardwareExecutionContext(
                project_dir=tmp_path,
                run_dir=tmp_path / "run_psu_bad",
                workshop=ws,
                workshop_sha256="abc",
                equipment=psu_eq,
                operation="explode",
            )
        )

    # Sigrok rejects bare string channels and lists supported protocols
    la_eq = InstrumentCapability(
        id="la1",
        kind="logic_analyzer",
        label="LA",
        tier=HardwareTier.TIER_A,
        channels=8,
        protocol_decode=["I2C", "SPI"],
        control=EquipmentControl(driver="sigrok_cli", endpoint="usb://0"),
    )
    la_driver = SigrokLogicAnalyzerDriver(runner=lambda cmd, cwd, t: (0, "ok", ""))
    with pytest.raises(HardwareError, match="non-empty list of channel names"):
        la_driver.execute(
            HardwareExecutionContext(
                project_dir=tmp_path,
                run_dir=tmp_path / "run_la",
                workshop=ws,
                workshop_sha256="abc",
                equipment=la_eq,
                operation="capture",
                parameters={"channels": "D0"},
            )
        )
    with pytest.raises(HardwareError, match="supported protocols: I2C, SPI"):
        la_driver.execute(
            HardwareExecutionContext(
                project_dir=tmp_path,
                run_dir=tmp_path / "run_la2",
                workshop=ws,
                workshop_sha256="abc",
                equipment=la_eq,
                operation="decode",
                parameters={"channels": ["D0"], "protocol": "CAN"},
            )
        )

    # FabricationQueueDriver catches bad template placeholders
    (tmp_path / "part.stl").write_text("solid", encoding="utf-8")
    fab_eq = FabricationCapability(
        id="fdm1",
        process="fdm",
        label="FDM",
        tier=HardwareTier.TIER_A,
        envelope=Vector3(
            x=Quantity(value=200.0, unit="mm"),
            y=Quantity(value=200.0, unit="mm"),
            z=Quantity(value=200.0, unit="mm"),
        ),
        control=EquipmentControl(
            driver="fabrication_queue",
            endpoint="local://slicer",
            command_template=["slicer", "{unknown_key}"],
            requires_human_approval=True,
            safety_limits=limits,
        ),
    )
    fab_driver = FabricationQueueDriver(runner=lambda cmd, cwd, t: (0, "ok", ""))
    with pytest.raises(HardwareError, match="Invalid slicer command_template"):
        fab_driver.execute(
            HardwareExecutionContext(
                project_dir=tmp_path,
                run_dir=tmp_path / "run_fab",
                workshop=ws,
                workshop_sha256="abc",
                equipment=fab_eq,
                operation="slice",
                parameters={"input_artifact": "part.stl"},
                approval=HumanApproval(approved=True, approver="eng", reason="test"),
            )
        )

    # Traveler warns on unknown and duplicate step_ids with valid step IDs listed
    traveler = MeasurementTraveler(
        traveler_id="trav-1",
        project="demo",
        spine_sha256="a" * 64,
        workshop_id="test_ws",
        workshop_sha256="b" * 64,
        steps=[
            TravelerStep(
                step_id="step-01",
                requirement_id="req-1",
                node_id="root",
                description="Check width",
                instructions="Measure width",
                target=Quantity(value=10.0, unit="mm"),
            )
        ],
    )
    _, _, _, warnings = evaluate_traveler_readings(
        traveler,
        [
            TravelerReading(step_id="step-01", value=Quantity(value=10.0, unit="mm")),
            TravelerReading(step_id="step-01", value=Quantity(value=10.0, unit="mm")),
            TravelerReading(step_id="step-99", value=Quantity(value=10.0, unit="mm")),
        ],
        workshop=ws,
        evidence_path="runs/test/readings.json",
    )
    assert any(
        "Unknown traveler step_id(s): step-99" in w and "step-01" in w for w in warnings
    )
    assert any(
        "Duplicate traveler reading(s) for step_id(s): step-01" in w for w in warnings
    )
