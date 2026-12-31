from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
import yaml
from eng_core.adapters.cadquery_adapter import CadBuildAdapter
from eng_core.exporters import export_gltf, export_usda
from eng_core.geometry import BuiltNode, Geometry
from eng_core.hardware.traveler import MeasurementTraveler
from eng_core.models import (
    Connection,
    Direction,
    Endpoint,
    Interface,
    Node,
    NodeKind,
    Port,
    PortDirection,
    PortKind,
    Project,
    Quantity,
    Requirement,
    Rotation,
    SolverRun,
    Source,
    Spine,
    Transform,
    Variant,
    Vector3,
)
from eng_core.service import EngineeringService
from eng_core.spine import (
    load_spine,
    merged_parameters,
    validate_project,
    validate_spine,
)
from eng_core.units import as_quantity
from eng_core.workshop import WorkshopProfile
from jsonschema import validate as validate_json
from pydantic import ValidationError

ROOT = Path(__file__).resolve().parents[3]
SAMPLE = ROOT / "examples" / "bracket_assembly"

CADQUERY_PLATE_SOURCE = '''"""CadQuery compatibility source used by the explicit-engine test."""

from __future__ import annotations

from typing import Protocol

import cadquery as cq


class Quantity(Protocol):
    @property
    def magnitude(self) -> float: ...

    def to(self, unit: str) -> Quantity: ...


def build(parameters: dict[str, Quantity]) -> cq.Workplane:
    length = parameters["length"].to("mm").magnitude
    width = parameters["width"].to("mm").magnitude
    thickness = parameters["thickness"].to("mm").magnitude
    hole_diameter = parameters["hole_diameter"].to("mm").magnitude
    plate = cq.Workplane("XY").box(
        length, width, thickness, centered=(True, True, False)
    )
    hole = (
        cq.Workplane("XY")
        .circle(hole_diameter / 2)
        .extrude(thickness * 3)
        .translate((0, 0, -thickness))
    )
    return plate.cut(hole)
'''


def test_spine_matches_generated_json_schema() -> None:
    raw = yaml.safe_load((SAMPLE / "spine.yaml").read_text())
    schema = json.loads((ROOT / "schema" / "spine.schema.json").read_text())
    validate_json(raw, schema)
    assert Spine.model_validate(raw).root.kind == NodeKind.ASSEMBLY


def test_sample_validation_and_pydantic_quantity_conversion() -> None:
    spine, report = validate_project(SAMPLE)
    assert spine is not None and report.valid and report.node_count == 3
    quantity = spine.root.children[0].parameters["length"]
    assert float(as_quantity(quantity).to("cm").magnitude) == 8.0


def test_invalid_unit_is_rejected(tmp_path: Path) -> None:
    project = tmp_path / "project"
    shutil.copytree(
        SAMPLE,
        project,
        ignore=shutil.ignore_patterns("runs", "artifacts", "__pycache__"),
    )
    raw = yaml.safe_load((project / "spine.yaml").read_text())
    raw["root"]["children"][0]["parameters"]["length"]["unit"] = "not_a_unit"
    (project / "spine.yaml").write_text(yaml.safe_dump(raw, sort_keys=False))
    _, report = validate_project(project)
    assert not report.valid
    assert any("Invalid quantity" in issue.message for issue in report.issues)


def test_unknown_connection_port_is_an_error(tmp_path: Path) -> None:
    project = tmp_path / "project"
    shutil.copytree(
        SAMPLE,
        project,
        ignore=shutil.ignore_patterns("runs", "artifacts", "__pycache__"),
    )
    raw = yaml.safe_load((project / "spine.yaml").read_text())
    raw["root"]["connections"][0]["target"]["port"] = "missing"
    (project / "spine.yaml").write_text(yaml.safe_dump(raw, sort_keys=False))
    _, report = validate_project(project)
    assert not report.valid
    assert any("Unknown target port" in issue.message for issue in report.issues)


def test_update_node_is_validated_and_atomic(tmp_path: Path) -> None:
    project = tmp_path / "project"
    shutil.copytree(
        SAMPLE,
        project,
        ignore=shutil.ignore_patterns("runs", "artifacts", "__pycache__"),
    )
    service = EngineeringService(project)
    service.update_node(
        "bracket", {"parameters": {"length": {"value": 90, "unit": "mm"}}}
    )
    length = load_spine(project).root.children[0].parameters["length"]
    assert isinstance(length, dict)
    assert length["value"] == 90
    before = (project / "spine.yaml").read_text()
    with pytest.raises(ValueError, match="validation"):
        service.update_node(
            "bracket", {"parameters": {"length": {"value": 90, "unit": "not_a_unit"}}}
        )
    assert (project / "spine.yaml").read_text() == before


def test_compiled_exporters_are_recursive_and_explicit(tmp_path: Path) -> None:
    node = Node(id="node", kind=NodeKind.PART)
    geometry = Geometry(
        vertices=[(0, 0, 0), (1000, 0, 0), (0, 1000, 0)],
        triangles=[(0, 1, 2)],
        volume=1,
    )
    built = BuiltNode(node=node, geometry=geometry)
    usda = tmp_path / "node.usda"
    gltf = tmp_path / "node.gltf"
    export_usda(built, usda, run_id="run", spine_sha256="abc")
    export_gltf(built, gltf, run_id="run", spine_sha256="abc")
    usd_text = usda.read_text()
    assert 'prepend apiSchemas = ["UsdPhysicsSceneAPI"]' in usd_text
    assert (
        'prepend apiSchemas = ["UsdPhysicsRigidBodyAPI", "UsdPhysicsCollisionAPI"]'
        in usd_text
    )
    assert (
        'prepend apiSchemas = ["UsdPhysicsCollisionAPI", "UsdPhysicsMeshCollisionAPI"]'
        in usd_text
    )
    assert "physics:rigidBody:enabled = 0" in usd_text
    document = json.loads(gltf.read_text())
    assert document["asset"]["version"] == "2.0"
    assert document["meshes"][0]["primitives"][0]["attributes"]["POSITION"] == 0
    assert all(
        0 <= child < len(document["nodes"])
        for node in document["nodes"]
        for child in node.get("children", [])
    )


def test_source_assembly_does_not_apply_its_own_transform_twice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter = CadBuildAdapter()
    from typing import Any

    captured: dict[str, Any] = {}

    def fake_execute(
        request: dict[str, Any], project_dir: Path, timeout: float
    ) -> dict[str, Any]:
        captured.update(request)
        Path(str(request["step_path"])).write_text("ISO-10303-21;\n", encoding="utf-8")
        return {}

    monkeypatch.setattr(adapter, "_execute", fake_execute)
    parent = Node(
        id="assembly",
        kind=NodeKind.ASSEMBLY,
        transform=Transform.model_validate(
            {
                "translation": {
                    "x": {"value": 10, "unit": "mm"},
                    "y": {"value": 0, "unit": "mm"},
                    "z": {"value": 0, "unit": "mm"},
                }
            }
        ),
    )
    child = Node(id="child", kind=NodeKind.PART)
    own = BuiltNode(node=parent, step_path=tmp_path / "own.step")
    adapter.assemble_node(
        parent,
        [BuiltNode(node=child, step_path=tmp_path / "child.step")],
        tmp_path,
        tmp_path,
        own=own,
    )
    assert captured["children"][0]["transform"] == {}
    assert captured["children"][1]["node_id"] == "child"


@pytest.mark.slow
@pytest.mark.parametrize("engine", ["solidcraft", "cadquery"])
def test_real_cad_vertical_slice(tmp_path: Path, engine: str) -> None:
    project = tmp_path / "project"
    shutil.copytree(
        SAMPLE,
        project,
        ignore=shutil.ignore_patterns("runs", "artifacts", "__pycache__"),
    )
    cad_build = CadBuildAdapter() if engine == "cadquery" else None
    if cad_build is not None:
        script = project / "scripts" / "parametric_plate.py"
        script.write_text(CADQUERY_PLATE_SOURCE)
    service = EngineeringService(project, cad_build=cad_build)
    result = service.run()
    assert result["status"] == "succeeded"
    assert (
        result["verification_status"] == "unverified"
    )  # manual fit review remains open
    latest = project / "artifacts" / "latest"
    assert {path.suffix for path in latest.glob("*.step")} == {".step"}
    for step in latest.glob("*.step"):
        assert "AP242_MANAGED_MODEL_BASED_3D_ENGINEERING" in step.read_text()
    assert (
        'prepend apiSchemas = ["UsdPhysicsSceneAPI"]'
        in (latest / "plate_assembly.usda").read_text()
    )
    assert (
        json.loads((latest / "plate_assembly.gltf").read_text())["asset"]["version"]
        == "2.0"
    )
    results = {row["requirement_id"]: row for row in result["requirement_results"]}
    assert results["bracket_minimum_volume"]["status"] == "pass"
    assert (
        results["bracket_minimum_volume"]["actual"]["value"]
        < result["metrics"]["volume"]["value"]
    )
    assert results["manual_fit_review"]["status"] == "unverified"
    build_record = service.get_run(result["build_run_id"])
    assert build_record["metadata"]["cad_implementation"] == engine
    if engine == "solidcraft":
        assert build_record["metadata"]["solidcraft_version"] == "0.75.0"
        assert build_record["metadata"]["solidcraft_mcp_protocol"]
    record = service.get_run(result["run_id"])
    assert record["metadata"]["build_run_id"] == result["build_run_id"]
    assert any(item["role"] == "solver-request" for item in record["inputs"])
    assert all(
        not path.startswith("/")
        for row in record["requirement_results"]
        for path in row["evidence"]
    )
    assert service.inspect()["stale"] is False
    script = project / "scripts" / "parametric_plate.py"
    script.write_text(script.read_text() + "\n# source-only change\n")
    inspection = service.inspect()
    assert inspection["stale"] is True
    assert inspection["latest_build"]["stale"] is True
    assert inspection["latest_solver"]["stale"] is True


@pytest.mark.usd
def test_usda_opens_with_openusd_runtime(tmp_path: Path) -> None:
    Usd = pytest.importorskip("pxr.Usd")
    UsdPhysics = pytest.importorskip("pxr.UsdPhysics")

    node = Node(id="node", kind=NodeKind.PART)
    geometry = Geometry(
        vertices=[(0, 0, 0), (1000, 0, 0), (0, 1000, 0)],
        triangles=[(0, 1, 2)],
        volume=1,
    )
    path = tmp_path / "node.usda"
    export_usda(
        BuiltNode(node=node, geometry=geometry), path, run_id="run", spine_sha256="abc"
    )
    stage = Usd.Stage.Open(str(path))
    assert stage is not None
    assert stage.GetDefaultPrim().GetCustomData()["run_id"] == "run"
    assert any(prim.HasAPI(UsdPhysics.RigidBodyAPI) for prim in stage.Traverse())


def test_all_generated_schemas_match_models() -> None:
    contracts = (
        ("spine.schema.json", Spine),
        ("solver-run.schema.json", SolverRun),
        ("workshop.schema.json", WorkshopProfile),
        ("traveler.schema.json", MeasurementTraveler),
    )
    for filename, model in contracts:
        committed = json.loads((ROOT / "schema" / filename).read_text(encoding="utf-8"))
        assert committed == model.model_json_schema(), f"{filename} is out of date"


@pytest.mark.parametrize(
    "bad_id",
    [
        "../escape",
        "foo/bar",
        "foo\\bar",
        ".hidden",
        "..",
        "has space",
        "-leading-dash",
        "dot.id",
    ],
)
def test_node_id_must_be_path_safe(bad_id: str, tmp_path: Path) -> None:
    with pytest.raises(ValidationError):
        Node(id=bad_id, kind=NodeKind.PART)

    # Defense in depth: validate_spine rejects unsafe IDs even on model_construct nodes.
    unsafe_node = Node.model_construct(id=bad_id, kind=NodeKind.PART)
    spine = Spine.model_construct(
        schema_version=1,
        project=Project(name="test"),
        root=unsafe_node,
        metadata={},
    )
    report = validate_spine(spine, tmp_path)
    assert not report.valid
    assert any("path-safe" in issue.message for issue in report.issues)


@pytest.mark.parametrize(
    "bad_script",
    [
        "/abs/path.py",
        "../outside.py",
        "scripts\\plate.py",
        "scripts//plate.py",
        "C:scripts/plate.py",
        "scripts/bad\x00.py",
    ],
)
def test_source_script_rejects_unsafe_paths(bad_script: str) -> None:
    with pytest.raises(ValidationError):
        Source(script=bad_script)


def test_unit_and_geometry_validation_rules() -> None:
    with pytest.raises(ValidationError):
        Quantity(value=1.0, unit="")
    with pytest.raises(ValidationError):
        Quantity(value=1.0, unit="   ")
    with pytest.raises(ValidationError):
        Quantity(value=float("nan"), unit="mm")
    with pytest.raises(ValidationError):
        Quantity(value=float("inf"), unit="mm")
    with pytest.raises(ValueError, match="finite"):
        as_quantity({"value": True, "unit": "mm"})
    with pytest.raises(ValidationError):
        Project(name="bad", default_length_unit="kg")
    with pytest.raises(ValidationError):
        Source(script="scripts/plate.py", length_unit="s")
    with pytest.raises(ValidationError):
        Vector3(
            x=Quantity(value=1, unit="kg"),
            y=Quantity(value=0, unit="mm"),
            z=Quantity(value=0, unit="mm"),
        )
    with pytest.raises(ValidationError):
        Rotation(angle=Quantity(value=10, unit="mm"))
    with pytest.raises(ValidationError):
        Rotation(axis=Direction(x=0, y=0, z=0))
    with pytest.raises(ValidationError):
        Port(
            id="face",
            kind=PortKind.MECHANICAL,
            normal=Direction(x=0, y=0, z=0),
        )
    with pytest.raises(ValidationError):
        Requirement(
            id="tol_no_target",
            description="Tolerance without target",
            tolerance=Quantity(value=1, unit="mm"),
        )
    with pytest.raises(ValidationError):
        Requirement(
            id="neg_tol",
            description="Negative tolerance",
            metric="bounding_box.x",
            target=Quantity(value=10, unit="mm"),
            tolerance=Quantity(value=-0.5, unit="mm"),
        )
    with pytest.raises(ValidationError):
        Requirement(
            id="bad_tol_dim",
            description="Incompatible tolerance dimension",
            metric="bounding_box.x",
            target=Quantity(value=10, unit="mm"),
            tolerance=Quantity(value=0.5, unit="kg"),
        )
    valid_req = Requirement(
        id="good_tol",
        description="Compatible tolerance unit",
        metric="bounding_box.x",
        target=Quantity(value=10, unit="mm"),
        tolerance=Quantity(value=0.001, unit="m"),
    )
    assert valid_req.tolerance is not None


def test_variant_deep_merge_and_recursive_validation(tmp_path: Path) -> None:
    node = Node(
        id="plate",
        kind=NodeKind.PART,
        parameters={
            "thickness": Quantity(value=5, unit="mm"),
            "dimensions": {
                "length": Quantity(value=80, unit="mm"),
                "width": Quantity(value=40, unit="mm"),
            },
            "finish": {"coating": "anodized", "color": "black"},
        },
        variants=[
            Variant(
                id="compact",
                parameter_overrides={
                    "thickness": Quantity(value=0.003, unit="m"),
                    "dimensions": {"length": Quantity(value=60, unit="mm")},
                    "finish": {"color": "clear"},
                },
            )
        ],
        active_variant="compact",
    )
    spine = Spine(project=Project(name="variants"), root=node)
    report = validate_spine(spine, tmp_path)
    assert report.valid, report.issues

    merged = merged_parameters(node)
    assert merged["thickness"] == Quantity(value=0.003, unit="m")
    assert merged["dimensions"] == {
        "length": Quantity(value=60, unit="mm"),
        "width": Quantity(value=40, unit="mm"),
    }
    assert merged["finish"] == {"coating": "anodized", "color": "clear"}

    # Mutating the merged result must not mutate node.parameters.
    assert isinstance(merged["finish"], dict)
    merged["finish"]["color"] = "red"
    assert node.parameters["finish"] == {"coating": "anodized", "color": "black"}

    with pytest.raises(ValueError, match="Unknown variant"):
        merged_parameters(node, variant_id="missing")

    # Unknown nested key, incompatible unit dimension, and type mismatch are caught.
    bad_node = Node(
        id="plate",
        kind=NodeKind.PART,
        parameters={
            "thickness": Quantity(value=5, unit="mm"),
            "dimensions": {"length": Quantity(value=80, unit="mm")},
        },
        variants=[
            Variant(
                id="broken",
                parameter_overrides={
                    "thickness": Quantity(value=2, unit="kg"),
                    "dimensions": {
                        "length": "not_a_quantity",
                        "unknown_nested": Quantity(value=1, unit="mm"),
                    },
                },
            )
        ],
    )
    bad_report = validate_spine(
        Spine(project=Project(name="variants"), root=bad_node), tmp_path
    )
    assert not bad_report.valid
    messages = [issue.message for issue in bad_report.issues]
    assert any("incompatible unit dimension" in msg for msg in messages)
    assert any("incompatible quantity type" in msg for msg in messages)
    assert any(
        "unknown parameter 'dimensions.unknown_nested'" in msg for msg in messages
    )


def test_port_direction_and_interface_compatibility(tmp_path: Path) -> None:
    def make_spine(
        src_dir: PortDirection,
        tgt_dir: PortDirection,
        src_iface: Interface | None,
        tgt_iface: Interface | None,
        *,
        self_loop: bool = False,
    ) -> Spine:
        part_a = Node(
            id="part_a",
            kind=NodeKind.PART,
            ports=[
                Port(
                    id="p_out",
                    kind=PortKind.ELECTRICAL,
                    direction=src_dir,
                    interface=src_iface,
                )
            ],
        )
        part_b = Node(
            id="part_b",
            kind=NodeKind.PART,
            ports=[
                Port(
                    id="p_in",
                    kind=PortKind.ELECTRICAL,
                    direction=tgt_dir,
                    interface=tgt_iface,
                )
            ],
        )
        target = (
            Endpoint(node="part_a", port="p_out")
            if self_loop
            else Endpoint(node="part_b", port="p_in")
        )
        root = Node(
            id="sys",
            kind=NodeKind.ASSEMBLY,
            children=[part_a, part_b],
            connections=[
                Connection(
                    id="bus",
                    kind=PortKind.ELECTRICAL,
                    source=Endpoint(node="part_a", port="p_out"),
                    target=target,
                )
            ],
        )
        return Spine(project=Project(name="ports"), root=root)

    # Valid output -> input with matching standard and compatible unit metadata.
    ok_spine = make_spine(
        PortDirection.OUTPUT,
        PortDirection.INPUT,
        Interface(
            standard="can.2_0b",
            metadata={
                "voltage": {"value": 24, "unit": "V"},
                "max_current": {"value": 5, "unit": "A"},
            },
        ),
        Interface(
            standard="can.2_0b",
            metadata={
                "voltage": {"value": 24000, "unit": "mV"},
                "max_current": {"value": 2, "unit": "A"},
            },
        ),
    )
    ok_report = validate_spine(ok_spine, tmp_path)
    assert ok_report.valid, ok_report.issues

    # Self-loop rejected.
    loop_report = validate_spine(
        make_spine(
            PortDirection.BIDIRECTIONAL,
            PortDirection.BIDIRECTIONAL,
            None,
            None,
            self_loop=True,
        ),
        tmp_path,
    )
    assert not loop_report.valid
    assert any("to itself" in issue.message for issue in loop_report.issues)

    # Direction mismatch: input -> output rejected.
    dir_report = validate_spine(
        make_spine(PortDirection.INPUT, PortDirection.OUTPUT, None, None),
        tmp_path,
    )
    assert not dir_report.valid
    assert any("direction 'input'" in issue.message for issue in dir_report.issues)
    assert any("direction 'output'" in issue.message for issue in dir_report.issues)

    # Incompatible interface standard rejected.
    std_report = validate_spine(
        make_spine(
            PortDirection.OUTPUT,
            PortDirection.INPUT,
            Interface(standard="can.2_0b"),
            Interface(standard="rs485.v1"),
        ),
        tmp_path,
    )
    assert not std_report.valid
    assert any(
        "incompatible interface standards" in issue.message
        for issue in std_report.issues
    )

    # Incompatible interface metadata quantity dimensions rejected.
    meta_report = validate_spine(
        make_spine(
            PortDirection.OUTPUT,
            PortDirection.INPUT,
            Interface(
                standard="dc.24v", metadata={"voltage": {"value": 24, "unit": "V"}}
            ),
            Interface(
                standard="dc.24v", metadata={"voltage": {"value": 24, "unit": "mm"}}
            ),
        ),
        tmp_path,
    )
    assert not meta_report.valid
    assert any(
        "incompatible unit dimensions" in issue.message for issue in meta_report.issues
    )

    # One-sided interface produces a warning without invalidating the spine.
    warn_report = validate_spine(
        make_spine(
            PortDirection.OUTPUT,
            PortDirection.INPUT,
            Interface(standard="dc.24v"),
            None,
        ),
        tmp_path,
    )
    assert warn_report.valid
    assert any(issue.severity == "warning" for issue in warn_report.issues)

    # Hierarchical delegation: parent input -> child input and child output -> parent output.
    delegation_spine = Spine(
        project=Project(name="delegation"),
        root=Node(
            id="top",
            kind=NodeKind.ASSEMBLY,
            ports=[
                Port(
                    id="ext_in", kind=PortKind.ELECTRICAL, direction=PortDirection.INPUT
                ),
                Port(
                    id="ext_out",
                    kind=PortKind.ELECTRICAL,
                    direction=PortDirection.OUTPUT,
                ),
            ],
            children=[
                Node(
                    id="sub",
                    kind=NodeKind.PART,
                    ports=[
                        Port(
                            id="in_p",
                            kind=PortKind.ELECTRICAL,
                            direction=PortDirection.INPUT,
                        ),
                        Port(
                            id="out_p",
                            kind=PortKind.ELECTRICAL,
                            direction=PortDirection.OUTPUT,
                        ),
                    ],
                )
            ],
            connections=[
                Connection(
                    id="delegate_in",
                    kind=PortKind.ELECTRICAL,
                    source=Endpoint(node="top", port="ext_in"),
                    target=Endpoint(node="sub", port="in_p"),
                ),
                Connection(
                    id="delegate_out",
                    kind=PortKind.ELECTRICAL,
                    source=Endpoint(node="sub", port="out_p"),
                    target=Endpoint(node="top", port="ext_out"),
                ),
            ],
        ),
    )
    delegation_report = validate_spine(delegation_spine, tmp_path)
    assert delegation_report.valid, delegation_report.issues


def test_evaluate_requirement_handles_malformed_and_non_finite_values() -> None:
    from eng_core.units import as_quantity
    from eng_core.verification import evaluate_requirement

    for bad_number in (float("nan"), float("inf"), float("-inf")):
        with pytest.raises(ValueError, match="finite"):
            as_quantity({"value": bad_number, "unit": "mm"})
        with pytest.raises(ValueError, match="finite"):
            as_quantity(bad_number)

    requirement = {
        "id": "req_length",
        "node_id": "part_a",
        "metric": "length",
        "operator": "<=",
        "target": {"value": 100.0, "unit": "mm"},
    }
    for malformed in (
        {"value": "not-a-number", "unit": "mm"},
        {"value": float("nan"), "unit": "mm"},
        {"value": float("inf"), "unit": "mm"},
        {"value": 10.0, "unit": "not_a_real_unit"},
        "malformed-string",
        None,
    ):
        result = evaluate_requirement(requirement, {"length": malformed}, ["run/a"])
        assert result["status"] == "error"
        assert result["actual"] is None
        assert "Could not evaluate 'length'" in result["message"]


def test_run_dir_rejects_dot_and_traversal(tmp_path: Path) -> None:
    project = tmp_path / "proj"
    EngineeringService.create_project(project, "Traversal Test")
    service = EngineeringService(project)
    for bad_id in ("", ".", "..", "../other", "a/b", "runs/.."):
        with pytest.raises(ValueError, match="Invalid run id"):
            service._run_dir(bad_id)
    valid = service._run_dir("20260101T000000000000Z-abcd1234")
    assert valid == (project / "runs" / "20260101T000000000000Z-abcd1234").resolve()


def test_cli_rejects_invalid_json_container_types(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    import sys

    from eng_core import cli

    project = tmp_path / "cli-proj"
    EngineeringService.create_project(project, "CLI Test")

    cases = [
        (
            ["eng-core", "run", str(project), "--params", "[1, 2]"],
            "--params must be a JSON object",
        ),
        (
            ["eng-core", "update-node", str(project), "root", "[]"],
            "patch must be a JSON object",
        ),
        (
            [
                "eng-core",
                "ingest-readings",
                str(project),
                "--traveler-id",
                "trav-1",
                "--readings",
                '{"a": 1}',
            ],
            "--readings must be a JSON array",
        ),
    ]
    for argv, expected_error in cases:
        monkeypatch.setattr(sys, "argv", argv)
        exit_code = cli.main()
        captured = capsys.readouterr()
        assert exit_code == 1
        assert expected_error in captured.err


def test_validate_spine_active_variant_and_enriched_messages(tmp_path: Path) -> None:

    # Missing spine.yaml gives clean message suggesting eng_create_project.
    _, missing_report = validate_project(tmp_path)
    assert not missing_report.valid
    assert any("eng_create_project" in i.message for i in missing_report.issues)

    # Pydantic ValidationError emits one issue per error item without URLs.
    (tmp_path / "spine.yaml").write_text("project: {}\nroot: {}\n", encoding="utf-8")
    _, schema_report = validate_project(tmp_path)
    assert not schema_report.valid
    assert len(schema_report.issues) >= 2
    assert all("errors.pydantic.dev" not in i.message for i in schema_report.issues)

    # Active variant, nested "value" dict without "unit", and enriched hints.
    child = Node(
        id="child_a",
        kind=NodeKind.ASSEMBLY,
        parameters={"outer": {"value": {"value": 5, "unit": "not_a_real_unit"}}},
        variants=[Variant(id="v1", parameter_overrides={"missing_param": 1})],
        source=Source(script="scripts/missing.py", entrypoint="build"),
        ports=[Port(id="p1", kind=PortKind.MECHANICAL)],
    )
    root = Node(
        id="root",
        kind=NodeKind.PART,
        children=[child],
        connections=[
            Connection(
                id="c1",
                kind=PortKind.MECHANICAL,
                source=Endpoint(node="child_a", port="p1"),
                target=Endpoint(node="child_a", port="p_missing"),
            )
        ],
    )
    spine = Spine(project=Project(name="Test"), root=root)
    spine.root.children[0].active_variant = "v_unknown"
    report = validate_spine(spine, tmp_path)
    messages = "\n".join(issue.message for issue in report.issues)
    assert "Unknown active_variant 'v_unknown'" in messages
    assert "defined variants: v1" in messages
    assert "allowed child kinds: none" in messages
    assert "available base parameters: outer" in messages
    assert "eng_write_source" in messages
    assert "available ports on 'child_a': p1" in messages
    assert "not_a_real_unit" in messages


def test_update_node_rfc7396_null_deletion_and_clear_errors(tmp_path: Path) -> None:
    project = tmp_path / "proj"
    EngineeringService.create_project(project, "Patch Test")
    service = EngineeringService(project)
    service.update_node("root", {"metadata": {"a": 1, "b": 2}})
    inspected = service.update_node("root", {"metadata": {"a": None}})
    assert inspected["spine"]["root"]["metadata"] == {
        "source_directory": "scripts",
        "b": 2,
    }
    with pytest.raises(ValueError, match="JSON object"):
        service.update_node("root", ["not", "a", "dict"])  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="available nodes: root"):
        service.update_node("nope", {"description": "x"})
    with pytest.raises(ValueError, match="eng_inspect"):
        service.get_run("missing-run-id")


def test_exporters_validate_meshes_and_transforms(tmp_path: Path) -> None:

    # Empty scene omits buffers and bufferViews in glTF.
    empty_root = BuiltNode(node=Node(id="empty_root", kind=NodeKind.ASSEMBLY))
    gltf_empty = tmp_path / "empty.gltf"
    export_gltf(empty_root, gltf_empty, run_id="r1", spine_sha256="abc")
    doc = json.loads(gltf_empty.read_text())
    assert "buffers" not in doc
    assert "bufferViews" not in doc

    # Non-empty vertices with empty triangles fails with node.id.
    bad_mesh = Geometry(vertices=[(0.0, 0.0, 0.0)], triangles=[], volume=1.0)
    built_bad_mesh = BuiltNode(
        node=Node(id="bad_mesh_node", kind=NodeKind.PART), geometry=bad_mesh
    )
    with pytest.raises(ValueError, match="bad_mesh_node"):
        export_gltf(built_bad_mesh, tmp_path / "m.gltf", run_id="r1", spine_sha256="a")
    with pytest.raises(ValueError, match="bad_mesh_node"):
        export_usda(built_bad_mesh, tmp_path / "m.usda", run_id="r1", spine_sha256="a")

    # Out-of-bounds triangle index fails with node.id.
    oob_mesh = Geometry(
        vertices=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
        triangles=[(0, 1, 9)],
        volume=1.0,
    )
    built_oob = BuiltNode(
        node=Node(id="oob_node", kind=NodeKind.PART), geometry=oob_mesh
    )
    with pytest.raises(ValueError, match="oob_node"):
        export_gltf(built_oob, tmp_path / "o.gltf", run_id="r1", spine_sha256="a")
    with pytest.raises(ValueError, match="oob_node"):
        export_usda(built_oob, tmp_path / "o.usda", run_id="r1", spine_sha256="a")

    # Zero rotation axis with nonzero angle fails with node.id.
    zero_rotation = Rotation.model_construct(
        axis=Direction(x=0.0, y=0.0, z=0.0),
        angle=Quantity(value=45.0, unit="deg"),
    )
    zero_axis_node = BuiltNode(
        node=Node(
            id="zero_axis_node",
            kind=NodeKind.PART,
            transform=Transform.model_construct(
                translation=None, rotation=zero_rotation, scale=1.0
            ),
        )
    )
    with pytest.raises(ValueError, match="zero_axis_node"):
        export_gltf(zero_axis_node, tmp_path / "z.gltf", run_id="r1", spine_sha256="a")
    with pytest.raises(ValueError, match="zero_axis_node"):
        export_usda(zero_axis_node, tmp_path / "z.usda", run_id="r1", spine_sha256="a")
