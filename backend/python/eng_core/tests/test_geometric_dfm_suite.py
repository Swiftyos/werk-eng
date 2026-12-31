"""Unit and real native integration tests for geometric_dfm, feature_based_dfm, fdm_dfm, and pcb_dfm."""

from __future__ import annotations

import importlib.util
import json
import platform
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import yaml
from eng_core.adapters.analysis_situs_adapter import (
    ANALYSIS_SITUS_SPEC,
    FeatureBasedDfmAdapter,
    evaluate_analysis_situs_report,
    generate_analysis_situs_tcl,
)
from eng_core.adapters.base import AdapterContext, AdapterError
from eng_core.adapters.geometric_dfm_adapter import GeometricDfmAdapter
from eng_core.adapters.kibot_adapter import (
    KIBOT_SPEC,
    PcbDfmAdapter,
    evaluate_kibot_report,
    generate_kibot_yaml,
    parse_kicad_drc_json,
    parse_kicad_drc_text,
    parse_kicad_erc_json,
    parse_kicad_erc_text,
)
from eng_core.adapters.registry import default_registry
from eng_core.adapters.runtime import ExecutionRuntime
from eng_core.adapters.slicer_dfm_adapter import (
    SLICER_DFM_SPEC,
    FdmDfmAdapter,
    parse_gcode_metadata,
)
from eng_core.geometry import BuiltNode
from eng_core.service import EngineeringService
from eng_core.spine import load_spine
from eng_core.workshop import validate_workshop

REPO_ROOT = Path(__file__).resolve().parents[3]
STARTER_LAB = REPO_ROOT / "examples" / "workshops" / "starter-lab.yaml"


def _make_project(
    tmp_path: Path,
    *,
    metadata: dict[str, Any] | None = None,
    requirements: list[dict[str, Any]] | None = None,
) -> Path:
    proj = tmp_path / "proj"
    proj.mkdir(parents=True, exist_ok=True)
    spine = {
        "schema_version": 1,
        "project": {"name": "DFM Test Project", "default_length_unit": "mm"},
        "root": {
            "id": "root",
            "kind": "assembly",
            "metadata": metadata or {},
            "requirements": requirements or [],
        },
    }
    (proj / "spine.yaml").write_text(
        yaml.safe_dump(spine, sort_keys=False), encoding="utf-8"
    )
    return proj


def _make_context(
    proj: Path, params: dict[str, Any] | None = None, *, run_name: str = "test-run"
) -> AdapterContext:
    run_dir = proj / "runs" / run_name
    run_dir.mkdir(parents=True, exist_ok=True)
    return AdapterContext(
        project_dir=proj,
        run_dir=run_dir,
        spine=load_spine(proj),
        parameters=params or {},
    )


def _unavailable_runtime() -> ExecutionRuntime:
    return ExecutionRuntime(
        which=lambda _name: None,
        import_checker=lambda _mod: (False, None),
        runner=lambda cmd, **kwargs: subprocess.CompletedProcess(
            cmd, 1, stdout="", stderr="missing"
        ),
    )


def _mock_runtime(
    binary_map: dict[str, str],
    on_run: Callable[[list[str], Path], subprocess.CompletedProcess[str]],
    *,
    docker_arch: str = "amd64",
    docker_digest: str = "ghcr.io/inti-cmnb/kicad8_auto_full@sha256:cb99320181b81c9b05a2b16ef276c96c3127e1dba192ceffbd9d67650d86870b",
) -> ExecutionRuntime:
    def runner(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        cwd = Path(kwargs.get("cwd", "."))
        if len(cmd) == 2 and cmd[1] in (
            "--version",
            "-v",
            "-version",
            "--help",
            "-help",
        ):
            return subprocess.CompletedProcess(
                cmd, 0, stdout=f"{Path(cmd[0]).name} 2.0.0\n", stderr=""
            )
        if cmd[0].endswith("docker") and len(cmd) >= 2 and cmd[1] == "info":
            return subprocess.CompletedProcess(
                cmd, 0, stdout=f"linux|{docker_arch}|29.6.2\n", stderr=""
            )
        if (
            cmd[0].endswith("docker")
            and len(cmd) >= 3
            and cmd[1] == "image"
            and cmd[2] == "inspect"
        ):
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout=f"linux|{docker_arch}|sha256:dfm001|{docker_digest}\n",
                stderr="",
            )
        return on_run(cmd, cwd)

    return ExecutionRuntime(
        which=lambda name: binary_map.get(name),
        import_checker=lambda _mod: (False, None),
        runner=runner,
    )


def test_registry_includes_functional_dfm_adapters() -> None:
    reg = default_registry()
    names = set(reg.names())
    for expected in ("geometric_dfm", "feature_based_dfm", "fdm_dfm", "pcb_dfm", "wiring_harness"):
        assert expected in names
    assert not {"analysis_situs", "slicer_dfm", "kibot"}.intersection(names)
    assert len(names) == 22
    probe = reg.probe("geometric_dfm")
    assert probe["available"] is True
    assert probe["adapter"] == "geometric_dfm"


def test_registry_docker_probe_never_reports_native_backend() -> None:
    reg = default_registry()
    docker_probes = reg.probe_all(backend="docker")
    assert len(docker_probes) == 22
    for entry in docker_probes:
        assert entry["backend"] != "native", (
            f"{entry['adapter']} returned native under backend='docker'"
        )
        if entry["available"]:
            assert entry["backend"] == "docker"

    native_only = (
        "geometric_dfm",
        "geometry_check",
        "mdo",
        "rf_network",
        "workshop_dfm",
    )
    by_name = {entry["adapter"]: entry for entry in docker_probes}
    for name in native_only:
        entry = by_name[name]
        assert entry["available"] is False
        assert entry["backend"] == "unavailable"
        assert (
            entry["unavailable_reason"] and "native-only" in entry["unavailable_reason"]
        )
        # Confirm auto/native behavior is unchanged
        assert reg.probe(name, backend="auto")["available"] is True
        assert reg.probe(name, backend="auto")["backend"] == "native"
        assert reg.probe(name, backend="native")["available"] is True
        assert reg.probe(name, backend="native")["backend"] == "native"


def test_geometric_dfm_refuses_explicit_docker_backend(tmp_path: Path) -> None:
    proj = _make_project(
        tmp_path,
        metadata={
            "geometric_dfm": {
                "parts": [
                    {
                        "id": "box_a",
                        "primitive": "box",
                        "size": [10.0, 10.0, 10.0],
                        "center": [0.0, 0.0, 0.0],
                    },
                ],
            }
        },
    )
    with pytest.raises(AdapterError, match="native-only"):
        GeometricDfmAdapter().run(_make_context(proj, params={"backend": "docker"}))
    with pytest.raises(AdapterError, match="native-only"):
        EngineeringService(proj).run("geometric_dfm", backend="docker")


@pytest.mark.parity
def test_geometric_dfm_real_ocp_interference_clearance_overhang_and_dfa(
    tmp_path: Path,
) -> None:
    """Real native OCP/CadQuery B-Rep interference, clearance, tool-access, insertion, and stack-up test."""
    import cadquery as cq

    proj = _make_project(
        tmp_path,
        metadata={
            "geometric_dfm": {
                "workshop_path": str(STARTER_LAB),
                "parts": [
                    {"id": "base_plate", "step": "base_plate.step"},
                    {"id": "baffle", "step": "baffle.step"},
                    {
                        "id": "overlapping_clip",
                        "primitive": "box",
                        "size": [10.0, 10.0, 6.0],
                        "center": [0.0, 0.0, 1.0],
                    },
                    {
                        "id": "spaced_sensor",
                        "primitive": "box",
                        "size": [10.0, 10.0, 6.0],
                        "center": [30.0, 0.0, 5.0],
                    },
                ],
                "tool_access": [
                    {
                        "id": "m3_blocked_screw",
                        "tool": "hex_driver",
                        "origin": [0.0, 0.0, 4.0],
                        "axis": [0.0, 0.0, 1.0],
                        "exclude_parts": ["base_plate", "overlapping_clip"],
                    },
                    {
                        "id": "m3_clear_screw",
                        "tool": "hex_driver",
                        "origin": [30.0, 0.0, 8.5],
                        "axis": [0.0, 0.0, 1.0],
                        "exclude_parts": ["spaced_sensor"],
                    },
                    {
                        "id": "solder_pad_access",
                        "tool": "soldering_iron",
                        "origin": [30.0, 0.0, 8.5],
                        "axis": [0.0, 0.0, 1.0],
                        "exclude_parts": ["spaced_sensor"],
                    },
                ],
                "assembly_sequence": [
                    {
                        "part_id": "baffle",
                        "insertion_vector": [0.0, 0.0, 1.0],
                        "distance": {"value": 20.0, "unit": "mm"},
                    },
                    {
                        "part_id": "base_plate",
                        "insertion_vector": [0.0, 0.0, 1.0],
                        "distance": {"value": 30.0, "unit": "mm"},
                    },
                    {
                        "part_id": "spaced_sensor",
                        "insertion_vector": [0.0, 0.0, 1.0],
                        "distance": {"value": 25.0, "unit": "mm"},
                    },
                ],
                "stackups": [
                    {
                        "id": "enclosure_gap",
                        "seed": 1234,
                        "samples": 4000,
                        "target_min": {"value": 0.1, "unit": "mm"},
                        "contributors": [
                            {
                                "id": "housing_inner",
                                "sign": 1,
                                "nominal": {"value": 50.0, "unit": "mm"},
                                "tolerance": {"value": 0.2, "unit": "mm"},
                            },
                            {
                                "id": "pcb_width",
                                "sign": -1,
                                "nominal": {"value": 49.0, "unit": "mm"},
                                "tolerance": {"value": 0.15, "unit": "mm"},
                            },
                        ],
                    }
                ],
                "iso_fits": [
                    {
                        "id": "bearing_clearance",
                        "nominal": {"value": 10.0, "unit": "mm"},
                        "hole_class": "H7",
                        "shaft_class": "g6",
                        "expected_fit": "clearance",
                    },
                    {
                        "id": "dowel_transition",
                        "nominal": {"value": 10.0, "unit": "mm"},
                        "hole_class": "H7",
                        "shaft_class": "js6",
                        "expected_fit": "transition",
                    },
                    {
                        "id": "press_pin",
                        "nominal": {"value": 10.0, "unit": "mm"},
                        "hole_class": "H7",
                        "shaft_class": "p6",
                        "expected_fit": "interference",
                    },
                ],
                "fdm_shrinkage": [
                    {
                        "id": "frame_span",
                        "material": "ABS",
                        "nominal": {"value": 120.0, "unit": "mm"},
                    }
                ],
                "insert_bosses": [
                    {
                        "id": "m3_good_boss",
                        "thread": "M3",
                        "hole_diameter": {"value": 4.0, "unit": "mm"},
                        "boss_od": {"value": 8.0, "unit": "mm"},
                        "boss_depth": {"value": 6.0, "unit": "mm"},
                    },
                    {
                        "id": "m3_thin_boss",
                        "thread": "M3",
                        "hole_diameter": {"value": 4.0, "unit": "mm"},
                        "boss_od": {"value": 5.5, "unit": "mm"},
                        "boss_depth": {"value": 3.0, "unit": "mm"},
                    },
                ],
            }
        },
        requirements=[
            {
                "id": "REQ-NO-INTERFERENCE",
                "description": "Zero solid interference",
                "category": "manufacturing",
                "metric": "interference_count",
                "adapter": "geometric_dfm",
                "operator": "==",
                "target": {"value": 0, "unit": "count"},
            }
        ],
    )

    # Export real STEP files: base_plate at z=[-2, 2], baffle hovering directly above at z=[18, 22] (creates overhang + blocks hex driver & upward insertion)
    cq.exporters.export(
        cq.Workplane("XY").box(20.0, 20.0, 4.0), str(proj / "base_plate.step")
    )
    cq.exporters.export(
        cq.Workplane("XY").box(20.0, 20.0, 4.0).translate((0.0, 0.0, 20.0)),
        str(proj / "baffle.step"),
    )

    svc = EngineeringService(proj)
    run = svc.run("geometric_dfm", backend="native")
    assert run["status"] == "succeeded"
    metrics = run["metrics"]

    # Exact boolean interference between base_plate and overlapping_clip
    assert metrics["interference_count"]["value"] == 1
    assert metrics["max_interference_volume"]["value"] > 100.0
    assert metrics["max_interference_volume"]["unit"] == "mm**3"

    # Tool accessibility caught blocked hex_driver hitting baffle, while clear hex_driver & soldering_iron passed
    assert metrics["tool_access_collisions"]["value"] == 1

    # Linear insertion caught base_plate colliding with already-installed baffle when moving +Z
    assert metrics["insertion_collisions"]["value"] == 1

    # Requirement correctly evaluated to fail because interference_count == 1
    assert run["requirement_results"][0]["status"] == "fail"

    # Inspect detailed JSON report
    report_path = proj / run["artifacts"][0]["path"]
    report = json.loads(report_path.read_text(encoding="utf-8"))
    assert report["workshop_id"] == "starter-lab"
    assert len(report["iso_fits"]) == 3
    assert [f["fit_type"] for f in report["iso_fits"]] == [
        "clearance",
        "transition",
        "interference",
    ]
    assert report["stackups"][0]["worst_case"]["min"]["value"] == pytest.approx(0.65)
    assert report["stackups"][0]["monte_carlo"]["yield_pct"] == pytest.approx(100.0)
    assert len(report["insert_bosses"]) == 2
    boss_findings = {
        f["feature_id"]: f["severity"]
        for f in report["findings"]
        if f["category"] == "heat_set_boss"
    }
    assert boss_findings["m3_good_boss"] == "pass"
    assert boss_findings["m3_thin_boss"] == "fail"

    # Deterministic Monte Carlo reproducibility check
    out2 = svc.run("geometric_dfm", backend="native")
    r2 = json.loads((proj / out2["artifacts"][0]["path"]).read_text(encoding="utf-8"))
    assert (
        r2["stackups"][0]["monte_carlo"]["mean"]
        == report["stackups"][0]["monte_carlo"]["mean"]
    )


@pytest.mark.parametrize("engine", ["trimesh", "fcl"])
@pytest.mark.parity
def test_geometric_dfm_real_trimesh_and_fcl_dispatch(
    tmp_path: Path, engine: str
) -> None:
    """Verify collision_engine='trimesh' and 'fcl' execute their real mesh/FCL engines."""
    if engine == "trimesh" and importlib.util.find_spec("trimesh") is None:
        pytest.skip("trimesh not installed")
    if engine == "fcl" and (
        importlib.util.find_spec("fcl") is None
        or importlib.util.find_spec("trimesh") is None
    ):
        pytest.skip("python-fcl / trimesh not installed")

    import cadquery as cq

    proj = _make_project(
        tmp_path,
        metadata={
            "geometric_dfm": {
                "collision_engine": engine,
                "workshop_path": str(STARTER_LAB),
                "parts": [
                    {"id": "base_plate", "step": "base_plate.step"},
                    {"id": "baffle", "step": "baffle.step"},
                    {
                        "id": "overlapping_clip",
                        "primitive": "box",
                        "size": [10.0, 10.0, 6.0],
                        "center": [0.0, 0.0, 1.0],
                    },
                    {
                        "id": "spaced_sensor",
                        "primitive": "box",
                        "size": [10.0, 10.0, 6.0],
                        "center": [30.0, 0.0, 5.0],
                    },
                ],
                "tool_access": [
                    {
                        "id": "m3_blocked_screw",
                        "tool": "hex_driver",
                        "origin": [0.0, 0.0, 4.0],
                        "axis": [0.0, 0.0, 1.0],
                        "exclude_parts": ["base_plate", "overlapping_clip"],
                    },
                    {
                        "id": "m3_clear_screw",
                        "tool": "hex_driver",
                        "origin": [30.0, 0.0, 8.5],
                        "axis": [0.0, 0.0, 1.0],
                        "exclude_parts": ["spaced_sensor"],
                    },
                ],
                "assembly_sequence": [
                    {
                        "part_id": "baffle",
                        "insertion_vector": [0.0, 0.0, 1.0],
                        "distance": {"value": 20.0, "unit": "mm"},
                    },
                    {
                        "part_id": "base_plate",
                        "insertion_vector": [0.0, 0.0, 1.0],
                        "distance": {"value": 30.0, "unit": "mm"},
                    },
                    {
                        "part_id": "spaced_sensor",
                        "insertion_vector": [0.0, 0.0, 1.0],
                        "distance": {"value": 25.0, "unit": "mm"},
                    },
                ],
            }
        },
    )
    cq.exporters.export(
        cq.Workplane("XY").box(20.0, 20.0, 4.0), str(proj / "base_plate.step")
    )
    cq.exporters.export(
        cq.Workplane("XY").box(20.0, 20.0, 4.0).translate((0.0, 0.0, 20.0)),
        str(proj / "baffle.step"),
    )

    svc = EngineeringService(proj)
    run = svc.run("geometric_dfm", backend="native")
    assert run["status"] == "succeeded"
    metrics = run["metrics"]
    assert metrics["interference_count"]["value"] == 1
    assert metrics["tool_access_collisions"]["value"] == 1
    assert metrics["insertion_collisions"]["value"] == 1
    assert "max_interference_volume" not in metrics

    report = json.loads(
        (proj / run["artifacts"][0]["path"]).read_text(encoding="utf-8")
    )
    assert report["review_status"] == "unreviewed"
    assert report["collision_engine"] == engine
    assert report["requested_collision_engine"] == engine
    assert report["interference_pairs"][0]["engine"] == engine
    assert all(
        m["watertight"] is True and m["faces"] >= 12
        for m in report["mesh_checks"].values()
    )
    # Verify spaced_sensor vs base_plate clearance (~15 mm along X)
    pair_clearances = {
        (p["part_a"], p["part_b"]): p["clearance_mm"] for p in report["clearance_pairs"]
    }
    assert pair_clearances[("base_plate", "spaced_sensor")] == pytest.approx(
        15.0, abs=0.2
    )


@pytest.mark.parity
def test_geometric_dfm_applies_spine_transforms_to_twenty_explicit_parts(
    tmp_path: Path,
) -> None:
    """Twenty local copies must not become 190 false clashes at the origin."""
    import cadquery as cq

    proj = _make_project(tmp_path)
    raw = yaml.safe_load((proj / "spine.yaml").read_text(encoding="utf-8"))
    children = []
    parts = []
    for index in range(20):
        pid = f"P-{index:02d}"
        children.append(
            {
                "id": pid,
                "kind": "part",
                "transform": {
                    "translation": {
                        "x": {"value": (index + 1) * 25.0, "unit": "mm"},
                        "y": {"value": 0.0, "unit": "mm"},
                        "z": {"value": 0.0, "unit": "mm"},
                    },
                    "rotation": {
                        "axis": {"x": 0.0, "y": 0.0, "z": 1.0},
                        "angle": {"value": (index % 4) * 90.0, "unit": "deg"},
                    },
                },
            }
        )
        parts.append({"id": pid, "step": "local.step"})
    raw["root"]["children"] = children
    raw["root"]["metadata"] = {"geometric_dfm": {"parts": parts}}
    (proj / "spine.yaml").write_text(
        yaml.safe_dump(raw, sort_keys=False), encoding="utf-8"
    )
    cq.exporters.export(
        cq.Workplane("XY").box(10.0, 10.0, 10.0), str(proj / "local.step")
    )

    adapter = GeometricDfmAdapter()
    positioned = adapter.run(_make_context(proj, run_name="positioned"))
    assert positioned.metrics["interference_count"].value == 0
    assert positioned.metadata["verification_status"] == "unverified"
    assert positioned.metadata["review_status"] == "unreviewed"
    positioned_report = json.loads(
        (proj / positioned.artifacts[0].path).read_text(encoding="utf-8")
    )
    assert positioned_report["applied_transform_count"] == 20
    assert positioned_report["findings_status"] == "pass"
    assert len(positioned_report["part_placements"]) == 20
    assert all(row["source"] == "spine" for row in positioned_report["part_placements"])

    unpositioned = adapter.run(
        _make_context(
            proj,
            {"apply_spine_transforms": False},
            run_name="unpositioned-control",
        )
    )
    assert unpositioned.metrics["interference_count"].value == 190
    assert unpositioned.metadata["verification_status"] == "fail"
    control_report = json.loads(
        (proj / unpositioned.artifacts[0].path).read_text(encoding="utf-8")
    )
    assert control_report["applied_transform_count"] == 0
    assert control_report["review_status"] == "unreviewed"


@pytest.mark.parity
def test_geometric_dfm_applies_nested_transforms_to_built_parts(tmp_path: Path) -> None:
    import cadquery as cq

    proj = _make_project(tmp_path)
    raw = yaml.safe_load((proj / "spine.yaml").read_text(encoding="utf-8"))
    raw["root"]["transform"] = {
        "translation": {
            "x": {"value": 500.0, "unit": "mm"},
            "y": {"value": 0.0, "unit": "mm"},
            "z": {"value": 0.0, "unit": "mm"},
        }
    }
    raw["root"]["children"] = [
        {"id": "base", "kind": "part"},
        {
            "id": "carrier",
            "kind": "assembly",
            "transform": {
                "translation": {
                    "x": {"value": 0.0, "unit": "mm"},
                    "y": {"value": 100.0, "unit": "mm"},
                    "z": {"value": 0.0, "unit": "mm"},
                },
                "rotation": {
                    "axis": {"x": 0.0, "y": 0.0, "z": 1.0},
                    "angle": {"value": 90.0, "unit": "deg"},
                },
            },
            "children": [
                {
                    "id": "cover",
                    "kind": "part",
                    "transform": {
                        "translation": {
                            "x": {"value": 20.0, "unit": "mm"},
                            "y": {"value": 0.0, "unit": "mm"},
                            "z": {"value": 0.0, "unit": "mm"},
                        },
                        "rotation": {
                            "axis": {"x": 0.0, "y": 0.0, "z": 1.0},
                            "angle": {"value": 90.0, "unit": "deg"},
                        },
                    },
                }
            ],
        },
    ]
    (proj / "spine.yaml").write_text(
        yaml.safe_dump(raw, sort_keys=False), encoding="utf-8"
    )
    cq.exporters.export(
        cq.Workplane("XY").box(10.0, 10.0, 10.0), str(proj / "base.step")
    )
    cq.exporters.export(
        cq.Workplane("XY").box(20.0, 10.0, 10.0), str(proj / "cover.step")
    )

    spine = load_spine(proj)
    base = spine.root.children[0]
    carrier = spine.root.children[1]
    cover = carrier.children[0]
    context = _make_context(proj, run_name="nested-build")
    context.build = BuiltNode(
        node=spine.root,
        children=[
            BuiltNode(node=base, step_path=proj / "base.step"),
            BuiltNode(
                node=carrier,
                children=[BuiltNode(node=cover, step_path=proj / "cover.step")],
            ),
        ],
    )
    result = GeometricDfmAdapter().run(context)
    assert result.metrics["interference_count"].value == 0
    assert result.metrics["min_clearance"].value == pytest.approx(110.0, abs=1e-6)
    assert result.metadata["part_input_mode"] == "build"
    report = json.loads((proj / result.artifacts[0].path).read_text(encoding="utf-8"))
    placements = {row["part_id"]: row for row in report["part_placements"]}
    assert len(placements["cover"]["transforms_leaf_to_root"]) == 2
    assert (
        placements["cover"]["transforms_leaf_to_root"][0]["translation"]["x"]["value"]
        == 20.0
    )
    assert (
        placements["cover"]["transforms_leaf_to_root"][1]["translation"]["y"]["value"]
        == 100.0
    )
    assert (
        report["applied_transform_count"] == 2
    )  # The root's 500 mm transform is excluded.


def test_geometric_dfm_rejects_empty_geometry_instead_of_reporting_zero(
    tmp_path: Path,
) -> None:
    proj = _make_project(tmp_path)
    with pytest.raises(AdapterError, match="no geometry was checked"):
        GeometricDfmAdapter().run(_make_context(proj))


def test_geometric_dfm_ocp_inconclusive_calculations_raise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import eng_core.adapters.geometric_dfm_adapter as geometric_module
    import OCP.BRepAlgoAPI as brep_algo
    import OCP.BRepExtrema as brep_extrema

    class FailedCommon:
        def __init__(self, *_args: object) -> None:
            pass

        def Build(self) -> None:
            pass

        def IsDone(self) -> bool:
            return False

    class FailedDistance:
        def __init__(self, *_args: object) -> None:
            pass

        def Perform(self) -> None:
            pass

        def IsDone(self) -> bool:
            return False

    monkeypatch.setattr(brep_algo, "BRepAlgoAPI_Common", FailedCommon)
    monkeypatch.setattr(brep_extrema, "BRepExtrema_DistShapeShape", FailedDistance)
    with pytest.raises(AdapterError, match="interference is inconclusive"):
        geometric_module._boolean_intersection_volume_mm3(object(), object())
    with pytest.raises(AdapterError, match="clearance is inconclusive"):
        geometric_module._min_distance_mm(object(), object())


def test_analysis_situs_unavailable_and_rejects_unvalidated_commercial_commands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert ANALYSIS_SITUS_SPEC.docker_image is None
    with pytest.raises(AdapterError, match="not validated or supported"):
        generate_analysis_situs_tcl(step_filename="housing.step", mode="cnc")
    with pytest.raises(AdapterError, match="not validated or supported"):
        generate_analysis_situs_tcl(step_filename="panel.step", mode="sheet_metal")

    metrics, _findings = evaluate_analysis_situs_report(
        {
            "min_internal_corner_radius_mm": 0.4,
            "max_pocket_ld_ratio": 5.5,
            "undercut_count": 1,
            "min_wall_thickness_mm": 0.6,
            "max_drill_ld_ratio": 7.2,
            "bend_relief_issues": 1,
            "min_bend_radius_mm": 0.5,
        },
        mode="sheet_metal",
        endmill_diameter_mm=2.0,
        min_wall_mm=0.8,
        max_pocket_ld=4.0,
        max_drill_ld=6.0,
        min_bend_radius_mm=1.0,
    )
    assert metrics["undercut_count"].value == 1
    assert metrics["fail_findings"].value >= 4

    # Clean reports remain evaluable even though no execution backend is validated.
    clean_metrics, _clean_findings = evaluate_analysis_situs_report(
        {
            "min_internal_corner_radius_mm": 2.5,
            "max_pocket_ld_ratio": 2.1,
            "undercut_count": 0,
            "min_wall_thickness_mm": 2.0,
            "max_drill_ld_ratio": 3.0,
        },
        mode="cnc",
        endmill_diameter_mm=2.0,
        min_wall_mm=0.8,
        max_pocket_ld=4.0,
        max_drill_ld=6.0,
        min_bend_radius_mm=1.0,
    )
    assert clean_metrics["fail_findings"].value == 0
    assert clean_metrics["min_internal_corner_radius"].unit == "mm"

    proj = _make_project(
        tmp_path,
        metadata={
            "feature_based_dfm": {
                "input_file": "housing.step",
                "mode": "cnc",
                "workshop_path": str(STARTER_LAB),
            }
        },
    )
    (proj / "housing.step").write_text("ISO-10303-21;\n", encoding="utf-8")

    # Even if docker is present, Analysis Situs has no verified Docker image and must report unavailable.
    rt_docker_only = _mock_runtime(
        {"docker": "/usr/local/bin/docker"},
        lambda cmd, cwd: subprocess.CompletedProcess(cmd, 0, "", ""),
    )
    avail = FeatureBasedDfmAdapter(runtime=rt_docker_only).probe_availability(
        backend="auto"
    )
    assert avail.available is False
    assert avail.backend == "unavailable"
    assert avail.docker_image is None
    docker_unavail = FeatureBasedDfmAdapter(runtime=rt_docker_only).run(
        _make_context(proj, run_name="test-run-docker")
    )
    assert docker_unavail.metadata["available"] is False
    assert docker_unavail.metadata["backend"] == "unavailable"

    # A native binary on linux/amd64 must not make the unvalidated command path available.
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(platform, "machine", lambda: "x86_64")
    rt_native = _mock_runtime(
        {"asiExe": "/usr/local/bin/asiExe"},
        lambda cmd, cwd: subprocess.CompletedProcess(cmd, 0, "", ""),
    )
    for backend in ("auto", "native", "docker"):
        native_avail = FeatureBasedDfmAdapter(runtime=rt_native).probe_availability(
            backend=backend
        )
        assert native_avail.available is False
        assert native_avail.backend == "unavailable"
        assert native_avail.docker_image is None
        assert (
            native_avail.unavailable_reason
            and "not validated" in native_avail.unavailable_reason
        )

    native_unavail = FeatureBasedDfmAdapter(runtime=rt_native).run(
        _make_context(proj, run_name="test-run-native")
    )
    assert native_unavail.metadata["available"] is False
    assert native_unavail.metadata["backend"] == "unavailable"
    assert native_unavail.metadata["docker_image"] is None
    report = json.loads(
        (proj / native_unavail.artifacts[0].path).read_text(encoding="utf-8")
    )
    assert report["available"] is False
    assert report["docker_image"] is None

    unavail = FeatureBasedDfmAdapter(runtime=_unavailable_runtime()).run(
        _make_context(proj)
    )
    assert unavail.metadata["available"] is False
    assert unavail.metadata["backend"] == "unavailable"


def test_slicer_dfm_gcode_parser_mock_missing_output_and_unavailable(
    tmp_path: Path,
) -> None:
    assert SLICER_DFM_SPEC.docker_image is None

    sample_gcode = (
        "; filament used [mm] = 4512.3\n"
        "; filament used [g] = 13.8\n"
        "; estimated printing time (normal mode) = 1h 12m 30s\n"
        "; support volume [mm3] = 240.5\n"
        "; overhang area [mm2] = 85.0\n"
        "; max bridge span [mm] = 11.2\n"
        "; total layers count = 140\n"
    )
    sample_parsed = parse_gcode_metadata(sample_gcode)
    assert sample_parsed["filament_mass_g"] == pytest.approx(13.8)
    assert sample_parsed["print_time_s"] == pytest.approx(4350.0)
    assert sample_parsed["layer_count"] == 140

    # PrusaSlicer real output uses ;LAYER_CHANGE records rather than '; total layers count ='
    prusa_gcode = (
        "; generated by PrusaSlicer 2.9.8\n"
        + ";LAYER_CHANGE\n;Z:0.2\n" * 49
        + "; filament used [mm] = 429.65\n"
        + "; filament used [cm3] = 1.03\n"
        + "; filament used [g] = 1.28\n"
        + "; total filament used [g] = 1.28\n"
        + "; estimated printing time (normal mode) = 12m 29s\n"
    )
    parsed = parse_gcode_metadata(prusa_gcode)
    assert parsed["layer_count"] == 49
    assert parsed["filament_length_mm"] == pytest.approx(429.65)
    assert parsed["filament_mass_g"] == pytest.approx(1.28)
    assert parsed["print_time_s"] == pytest.approx(749.0)

    proj = _make_project(
        tmp_path,
        metadata={
            "fdm_dfm": {"input_file": "part.stl", "workshop_path": str(STARTER_LAB)}
        },
    )
    (proj / "part.stl").write_text("solid test\nendsolid test\n", encoding="utf-8")

    assert (
        FdmDfmAdapter(runtime=_unavailable_runtime())
        .run(_make_context(proj))
        .metadata["available"]
        is False
    )

    seen_cmd: list[str] = []

    def on_slice(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        seen_cmd.extend(cmd)
        (cwd / "dryrun.gcode").write_text(prusa_gcode, encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="Sliced\n", stderr="")

    rt = _mock_runtime({"prusa-slicer": "/opt/homebrew/bin/prusa-slicer"}, on_slice)
    res = FdmDfmAdapter(runtime=rt).run(_make_context(proj))
    assert res.metadata["backend"] == "native"
    assert res.metrics["layer_count"].value == 49
    assert res.metrics["filament_mass"].value == pytest.approx(1.28)
    assert res.metrics["filament_mass"].unit == "g"
    assert res.metrics["print_time"].value == pytest.approx(749.0)
    assert any(arg.startswith("--filament-density=") for arg in seen_cmd)

    def on_orca_slice(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "dryrun.gcode").write_text(sample_gcode, encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="Sliced\n", stderr="")

    rt_orca = _mock_runtime(
        {"orca-slicer": "/usr/local/bin/orca-slicer"}, on_orca_slice
    )
    res_orca = FdmDfmAdapter(runtime=rt_orca).run(
        _make_context(proj, run_name="r-orca")
    )
    assert res_orca.metadata["backend"] == "native"
    assert res_orca.metrics["layer_count"].value == 140
    assert res_orca.metrics["filament_mass"].value == pytest.approx(13.8)
    assert res_orca.metrics["filament_mass"].unit == "g"
    assert res_orca.metrics["print_time"].value == pytest.approx(4350.0)
    assert res_orca.metrics["print_time"].unit == "s"

    # Missing dryrun.gcode must raise AdapterError rather than returning silent zeros
    rt_empty = _mock_runtime(
        {"prusa-slicer": "/opt/homebrew/bin/prusa-slicer"},
        lambda cmd, cwd: subprocess.CompletedProcess(cmd, 0, stdout="OK\n", stderr=""),
    )
    with pytest.raises(AdapterError, match="without writing dryrun.gcode"):
        FdmDfmAdapter(runtime=rt_empty).run(_make_context(proj, run_name="r-empty"))


@pytest.mark.parity
def test_slicer_dfm_real_prusaslicer_binary(tmp_path: Path) -> None:
    if not (
        shutil.which("prusa-slicer")
        or shutil.which("/Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer")
    ):
        pytest.skip("prusa-slicer not installed")

    import cadquery as cq

    proj = _make_project(
        tmp_path,
        metadata={
            "fdm_dfm": {"input_file": "cube.stl", "workshop_path": str(STARTER_LAB)}
        },
    )
    cq.exporters.export(
        cq.Workplane("XY").box(10.0, 10.0, 10.0), str(proj / "cube.stl")
    )

    svc = EngineeringService(proj)
    run = svc.run("fdm_dfm", backend="native")
    assert run["status"] == "succeeded"
    assert run["backend"] == "native"
    assert run["metrics"]["layer_count"]["value"] == 49
    assert run["metrics"]["filament_length"]["value"] > 300.0
    assert run["metrics"]["filament_mass"]["value"] > 0.5
    assert run["metrics"]["print_time"]["value"] > 60.0


def test_kibot_parsers_exit_codes_missing_output_and_platform_gate(
    tmp_path: Path,
) -> None:
    assert KIBOT_SPEC.docker_platforms == ("linux/amd64",)
    cfg = generate_kibot_yaml(run_erc=True, run_drc=True, min_trace_mm=0.127)
    assert (
        "format: JSON" in cfg
        and "drc:" in cfg
        and "erc:" in cfg
        and "min_trace_mm: 0.127" in cfg
    )

    # Verify KiCad DRC JSON parsing
    drc_json_parsed = parse_kicad_drc_json(
        {
            "violations": [
                {"type": "clearance", "severity": "error"},
                {"type": "annular_width", "severity": "error"},
                {"type": "solder_mask_bridge", "severity": "error"},
                {"type": "courtyards_overlap", "severity": "error"},
                {"type": "text_height", "severity": "warning"},
            ],
            "unconnected_items": [{"description": "unconnected pad"}],
            "schematic_parity": [],
        }
    )
    assert drc_json_parsed["drc_errors"] == 5
    assert drc_json_parsed["drc_warnings"] == 1
    assert drc_json_parsed["unconnected_pads"] == 1
    assert drc_json_parsed["trace_space_violations"] == 1
    assert drc_json_parsed["annular_ring_violations"] == 1
    assert drc_json_parsed["solder_mask_slivers"] == 1
    assert drc_json_parsed["courtyard_collisions"] == 1

    # Verify KiCad DRC text parsing (real tiny-drc.txt & violation report formats)
    drc_txt_clean = (
        "** Drc report for tiny.kicad_pcb **\n"
        "** Found 0 DRC violations **\n"
        "** Found 0 unconnected pads **\n"
        "** End of Report **\n"
    )
    assert parse_kicad_drc_text(drc_txt_clean)["drc_errors"] == 0

    drc_txt_fail = (
        "** Drc report for board.kicad_pcb **\n"
        "** Found 2 DRC violations **\n"
        "[clearance]: Clearance violation\n    ; error\n"
        "[text_height]: Text height\n    ; warning\n"
        "** Found 0 unconnected pads **\n"
    )
    parsed_txt = parse_kicad_drc_text(drc_txt_fail)
    assert parsed_txt["drc_errors"] == 1
    assert parsed_txt["drc_warnings"] == 1
    assert parsed_txt["trace_space_violations"] == 1

    # Verify KiCad ERC JSON & text parsing
    assert parse_kicad_erc_json(
        {"sheets": [{"violations": [{"severity": "error"}, {"severity": "warning"}]}]}
    ) == {
        "erc_errors": 1,
        "erc_warnings": 1,
    }
    assert parse_kicad_erc_text(
        "** ERC report **\n** ERC messages: 3  Errors 2  Warnings 1\n"
    ) == {
        "erc_errors": 2,
        "erc_warnings": 1,
    }

    ws, _ = validate_workshop(STARTER_LAB)
    metrics, _findings = evaluate_kibot_report(
        {
            "erc_errors": 0,
            "drc_errors": 0,
            "trace_space_violations": 0,
            "annular_ring_violations": 0,
            "solder_mask_slivers": 0,
            "courtyard_collisions": 0,
            "board_width_mm": 80.0,
            "board_height_mm": 60.0,
        },
        workshop=ws,
    )
    assert metrics["fail_findings"].value == 0
    assert metrics["reflow_hotplate_margin"].value == pytest.approx(20.0)

    proj = _make_project(
        tmp_path,
        metadata={
            "pcb_dfm": {"pcb": "board.kicad_pcb", "workshop_path": str(STARTER_LAB)}
        },
    )
    (proj / "board.kicad_pcb").write_text("(kicad_pcb)\n", encoding="utf-8")
    (proj / "board.kicad_pro").write_text("{}\n", encoding="utf-8")

    assert (
        PcbDfmAdapter(runtime=_unavailable_runtime())
        .run(_make_context(proj))
        .metadata["available"]
        is False
    )

    # Official KiBot Docker image is linux/amd64-only: must fail closed on arm64 Docker daemon
    rt_arm64_docker = _mock_runtime(
        {"docker": "/usr/local/bin/docker"},
        lambda cmd, cwd: subprocess.CompletedProcess(cmd, 0, "", ""),
        docker_arch="aarch64",
    )
    assert (
        PcbDfmAdapter(runtime=rt_arm64_docker)
        .probe_availability(backend="docker")
        .available
        is False
    )

    # Violation exit code 5 (DRC_ERROR) with real *-drc.json report is parsed into fail findings,
    # and companion board.kicad_pro is staged alongside board.kicad_pcb.
    staged_pro_seen = {"ok": False}

    def on_kibot_drc_fail(
        cmd: list[str], cwd: Path
    ) -> subprocess.CompletedProcess[str]:
        staged_pro_seen["ok"] = (cwd / "board.kicad_pro").is_file()
        out_dir = cwd / "out"
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "board-drc.json").write_text(
            json.dumps(
                {
                    "violations": [
                        {
                            "type": "clearance",
                            "severity": "error",
                            "description": "Clearance violation (0.10 mm < 0.127 mm)",
                            "items": [
                                {
                                    "description": "Track [GND] on F.Cu",
                                    "pos": {"x": 12.5, "y": 8.0},
                                }
                            ],
                        }
                    ],
                    "unconnected_items": [],
                    "schematic_parity": [],
                }
            ),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(cmd, 5, stdout="DRC errors\n", stderr="")

    rt_native = _mock_runtime({"kibot": "/opt/homebrew/bin/kibot"}, on_kibot_drc_fail)
    res = PcbDfmAdapter(runtime=rt_native).run(_make_context(proj))
    assert staged_pro_seen["ok"] is True
    assert res.metadata["backend"] == "native"
    assert res.metrics["drc_errors"].value == 1
    assert res.metrics["trace_space_violations"].value == 1
    assert res.metrics["fail_findings"].value >= 2
    assert res.metadata["diagnostics_total"] == 1
    assert res.metadata["diagnostics_truncated"] is False
    assert res.metadata["diagnostics_by_type"] == {"clearance": 1}
    assert res.metadata["diagnostics"][0]["items"][0]["net"] == "GND"
    assert res.metadata["diagnostics"][0]["items"][0]["layer"] == "F.Cu"
    assert res.metadata["diagnostics"][0]["items"][0]["pos_mm"] == {
        "x": 12.5,
        "y": 8.0,
    }

    # Missing expected DRC report must raise AdapterError rather than silently returning 0 errors
    def on_kibot_missing(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "out").mkdir(parents=True, exist_ok=True)
        return subprocess.CompletedProcess(cmd, 0, stdout="Done\n", stderr="")

    rt_missing = _mock_runtime({"kibot": "/opt/homebrew/bin/kibot"}, on_kibot_missing)
    with pytest.raises(AdapterError, match="without writing expected DRC report"):
        PcbDfmAdapter(runtime=rt_missing).run(_make_context(proj, run_name="r-missing"))

    def on_kibot(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        out_dir = cwd / "out"
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "kibot-summary.json").write_text(
            json.dumps(
                {
                    "erc_errors": 0,
                    "drc_errors": 0,
                    "board_width_mm": 120.0,
                    "board_height_mm": 90.0,
                }
            ),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(cmd, 0, stdout="KiBot done\n", stderr="")

    rt_docker = _mock_runtime({"docker": "/usr/local/bin/docker"}, on_kibot)
    res_docker = PcbDfmAdapter(runtime=rt_docker).run(
        _make_context(proj, run_name="r-docker")
    )
    assert res_docker.metadata["backend"] == "docker"
    assert res_docker.metrics["reflow_hotplate_margin"].value == pytest.approx(-20.0)
    assert res_docker.metrics["warn_findings"].value == 1


@pytest.mark.parity
def test_kibot_real_binary_on_kicad_pcb(tmp_path: Path) -> None:
    if not shutil.which("kibot"):
        pytest.skip("kibot not installed")

    sample_pcb = Path("/tmp/engbench-kicad-tiny.t2XIDS/tiny.kicad_pcb")
    sample_pro = Path("/tmp/engbench-kicad-tiny.t2XIDS/tiny.kicad_pro")
    if not sample_pcb.is_file():
        pytest.skip("tiny.kicad_pcb fixture not present")

    proj = _make_project(
        tmp_path,
        metadata={
            "pcb_dfm": {"pcb": "tiny.kicad_pcb", "workshop_path": str(STARTER_LAB)}
        },
    )
    (proj / "tiny.kicad_pcb").write_bytes(sample_pcb.read_bytes())
    if sample_pro.is_file():
        (proj / "tiny.kicad_pro").write_bytes(sample_pro.read_bytes())

    svc = EngineeringService(proj)
    run = svc.run("pcb_dfm", backend="native")
    assert run["status"] == "succeeded"
    assert run["backend"] == "native"
    assert run["metrics"]["drc_errors"]["value"] == 0
    assert any(a["path"].endswith("tiny-drc.json") for a in run["artifacts"])
