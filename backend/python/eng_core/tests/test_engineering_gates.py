"""Unit and integration tests for Phase 1 & 2 engineering reliability gates."""

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
from eng_core.adapters.base import AdapterContext
from eng_core.adapters.blender_adapter import generate_blender_script
from eng_core.adapters.calculix_adapter import StructuralAnalysisAdapter
from eng_core.adapters.calculix_mesh import (
    convert_c3d10_to_c3d4,
    parse_gmsh_msh2_ascii,
    sanitize_calculix_inp_mesh,
    should_fallback_to_c3d4,
)
from eng_core.adapters.geometry_check import GeometryCheckAdapter
from eng_core.adapters.geometry_check_worker import (
    _box_geometry,
    measure,
    meshes_interfere,
)
from eng_core.adapters.geometry_check_worker import run as run_geometry_worker
from eng_core.adapters.runtime import ExecutionOutcome, ExecutionRuntime
from eng_core.adapters.solidcraft_runner import SolidCraftMcpSession, _assemble_async
from eng_core.geometry import BuiltNode, Geometry
from eng_core.models import (
    ComparisonOperator,
    Node,
    NodeKind,
    Project,
    Quantity,
    Requirement,
    Spine,
)


def _hollow_box_geometry(
    outer_min: tuple[float, float, float],
    outer_max: tuple[float, float, float],
    wall: float,
    unit: str = "mm",
) -> Geometry:
    """Construct a closed hollow rectangular shell (outer box + inward-facing cavity)."""

    outer = _box_geometry(outer_min, outer_max, unit)
    inner_min = (outer_min[0] + wall, outer_min[1] + wall, outer_min[2] + wall)
    inner_max = (outer_max[0] - wall, outer_max[1] - wall, outer_max[2] - wall)
    inner = _box_geometry(inner_min, inner_max, unit)
    offset = len(outer.vertices)
    # Reverse triangle winding for the internal cavity boundary.
    inner_tris = [
        (i0 + offset, i2 + offset, i1 + offset) for i0, i1, i2 in inner.triangles
    ]
    outer_vol = float(outer.volume or 0.0)
    inner_vol = float(inner.volume or 0.0)
    return Geometry(
        vertices=[*outer.vertices, *inner.vertices],
        triangles=[*outer.triangles, *inner_tris],
        length_unit=unit,
        volume=max(0.0, outer_vol - inner_vol),
    )


def test_solidcraft_session_aexit_preserves_primary_exception() -> None:
    """Teardown BrokenResourceError must not mask the original error."""

    class _FailingStack:
        async def aclose(self) -> None:
            raise BrokenPipeError("stdio teardown broken resource")

    async def _run() -> None:
        session = SolidCraftMcpSession([Path(".")], timeout=5.0)
        session._stack = _FailingStack()  # type: ignore[assignment]
        with pytest.raises(RuntimeError, match="original SMLib import error"):
            async with session:
                # Bypass real __aenter__ by setting _stack directly and invoking __aexit__
                raise RuntimeError("original SMLib import error")

    # Test __aexit__ directly so __aenter__ does not spawn SolidCraft binary.
    async def _run_aexit() -> None:
        session = SolidCraftMcpSession([Path(".")], timeout=5.0)
        session._stack = _FailingStack()  # type: ignore[assignment]
        await session.__aexit__(
            RuntimeError, RuntimeError("original SMLib import error"), None
        )
        assert session._stack is None
        # When exc is None, teardown errors must still propagate.
        session._stack = _FailingStack()  # type: ignore[assignment]
        with pytest.raises(BrokenPipeError, match="stdio teardown"):
            await session.__aexit__(None, None, None)

    asyncio.run(_run_aexit())
    assert _run is not None


def test_solidcraft_assemble_unmasks_step_import_warnings(tmp_path: Path) -> None:
    """Assembly failures with STEP/SMLib warnings surface after clean session exit."""

    step_child = tmp_path / "child.step"
    step_child.write_text("ISO-10303-21;\nEND-ISO-10303-21;\n", encoding="utf-8")

    class _FakeSession:
        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            self.exited = False

        async def __aenter__(self) -> _FakeSession:
            return self

        async def __aexit__(self, *_args: Any) -> None:
            self.exited = True

        async def new_design(self, _name: str) -> None:
            return None

        async def insert_step(self, *_args: Any) -> dict[str, Any]:
            return {
                "created_bodies": ["b1"],
                "warnings": ["SMLib non-manifold edge repaired on import"],
            }

    with patch(
        "eng_core.adapters.solidcraft_runner.SolidCraftMcpSession", _FakeSession
    ):
        with pytest.raises(RuntimeError, match="SMLib non-manifold edge"):
            asyncio.run(
                _assemble_async(
                    {
                        "node_id": "top",
                        "step_path": str(tmp_path / "top.step"),
                        "children": [
                            {"node_id": "housing", "step_path": str(step_child)}
                        ],
                    }
                )
            )


def test_sanitize_calculix_inp_mesh_strips_1d_and_2d_boundary_blocks() -> None:
    raw_inp = """** Gmsh Abaqus export
*NODE
1, 0.0, 0.0, 0.0
2, 1.0, 0.0, 0.0
3, 0.0, 1.0, 0.0
4, 0.0, 0.0, 1.0
*ELEMENT, TYPE=T3D2, ELSET=Line1
1, 1, 2
2, 2, 3
*ELEMENT, TYPE=CPS3, ELSET=Surface1
3, 1, 2, 3
*ELEMENT, TYPE=C3D4, ELSET=Volume1
4, 1, 2, 3, 4
*NSET, NSET=ALLNODES
1, 2, 3, 4
"""
    sanitized, stripped = sanitize_calculix_inp_mesh(raw_inp)
    assert stripped == {"T3D2": 2, "CPS3": 1}
    assert "T3D2" not in sanitized
    assert "CPS3" not in sanitized
    assert "*ELEMENT, TYPE=C3D4, ELSET=Volume1" in sanitized
    assert "4, 1, 2, 3, 4" in sanitized
    assert "*NSET, NSET=ALLNODES" in sanitized


def test_convert_c3d10_to_c3d4_prunes_midside_nodes() -> None:
    msh2 = """$MeshFormat
2.2 0 8
$EndMeshFormat
$Nodes
10
1 0.0 0.0 0.0
2 10.0 0.0 0.0
3 0.0 10.0 0.0
4 0.0 0.0 10.0
5 5.0 0.0 0.0
6 5.0 5.0 0.0
7 0.0 5.0 0.0
8 0.0 0.0 5.0
9 5.0 0.0 5.0
10 0.0 5.0 5.0
$EndNodes
$Elements
1
1 11 2 1 1 1 2 3 4 5 6 7 8 9 10
$EndElements
"""
    mesh = parse_gmsh_msh2_ascii(msh2)
    assert len(mesh.nodes) == 10
    assert mesh.solid_elements[0].element_type == 11

    c3d4 = convert_c3d10_to_c3d4(mesh)
    assert set(c3d4.nodes.keys()) == {1, 2, 3, 4}
    assert len(c3d4.solid_elements) == 1
    assert c3d4.solid_elements[0].element_type == 4
    assert c3d4.solid_elements[0].nodes == (1, 2, 3, 4)
    assert should_fallback_to_c3d4("", "*ERROR in e_c3d: nonpositive jacobian")
    assert not should_fallback_to_c3d4("Job finished", "")


def test_calculix_adapter_falls_back_from_c3d10_to_c3d4(tmp_path: Path) -> None:
    msh2 = """$MeshFormat
2.2 0 8
$EndMeshFormat
$Nodes
10
1 0.0 0.0 0.0
2 10.0 0.0 0.0
3 0.0 10.0 0.0
4 0.0 0.0 10.0
5 5.0 0.0 0.0
6 5.0 5.0 0.0
7 0.0 5.0 0.0
8 0.0 0.0 5.0
9 5.0 0.0 5.0
10 0.0 5.0 5.0
$EndNodes
$Elements
1
1 11 2 1 1 1 2 3 4 5 6 7 8 9 10
$EndElements
"""
    spine_file = tmp_path / "spine.yaml"
    spine_file.write_text("project:\n  name: bracket\n", encoding="utf-8")
    spine_sha = hashlib.sha256(spine_file.read_bytes()).hexdigest()
    mesh_run_dir = tmp_path / "runs" / "mesh-1"
    mesh_run_dir.mkdir(parents=True)
    mesh_file = mesh_run_dir / "part.msh"
    mesh_file.write_text(msh2, encoding="utf-8")
    mesh_sha = hashlib.sha256(mesh_file.read_bytes()).hexdigest()
    (mesh_run_dir / "run.json").write_text(
        json.dumps(
            {
                "run_id": "mesh-1",
                "adapter": "meshing",
                "status": "succeeded",
                "spine_sha256": spine_sha,
                "source_hashes": {},
                "outputs": [
                    {
                        "path": "runs/mesh-1/part.msh",
                        "role": "mesh-msh",
                        "sha256": mesh_sha,
                        "media_type": "text/plain",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    run_dir = tmp_path / "runs" / "fea-1"
    run_dir.mkdir(parents=True)
    spine = Spine(
        project=Project(name="bracket"),
        root=Node(id="bracket", kind=NodeKind.PART),
    )

    calls: list[str] = []

    class _FallbackRuntime(ExecutionRuntime):
        def execute(
            self, spec: Any, args: list[str], **kwargs: Any
        ) -> ExecutionOutcome:
            work_dir = Path(kwargs["work_dir"])
            mesh_inc = (work_dir / "mesh.inc").read_text(encoding="utf-8")
            calls.append("C3D10" if "C3D10" in mesh_inc else "C3D4")
            if len(calls) == 1:
                return ExecutionOutcome(
                    available=True,
                    succeeded=False,
                    backend="native",
                    command=["ccx", *args],
                    returncode=1,
                    stdout="",
                    stderr="*ERROR in e_c3d: nonpositive jacobian determinant in element 1",
                )
            (work_dir / "case.dat").write_text(
                " displacements (vx,vy,vz) for set NALL and time  0.1000000E+01\n"
                "        1  0.000000E+00  0.000000E+00  0.000000E+00\n"
                "        2  1.000000E-02  0.000000E+00  0.000000E+00\n"
                " stresses (elem, integ.pnt.,sxx,syy,szz,sxy,sxz,syz) for set EALL and time  0.1000000E+01\n"
                "        1   1  1.200000E+01  0.000000E+00  0.000000E+00  0.000000E+00  0.000000E+00  0.000000E+00\n",
                encoding="utf-8",
            )
            return ExecutionOutcome(
                available=True,
                succeeded=True,
                backend="native",
                command=["ccx", *args],
                returncode=0,
                stdout="Job finished",
                stderr="",
            )

    adapter = StructuralAnalysisAdapter(runtime=_FallbackRuntime())
    context = AdapterContext(
        project_dir=tmp_path,
        spine=spine,
        run_dir=run_dir,
        parameters={
            "mesh_artifact": {"run_id": "mesh-1", "path": "runs/mesh-1/part.msh"},
            "youngs_modulus": {"value": 69000.0, "unit": "MPa"},
            "poissons_ratio": 0.33,
            "static_case": {
                "node_sets": {
                    "FIXED": {
                        "axis": "x",
                        "at": {"value": 0.0, "unit": "mm"},
                        "tolerance": {"value": 1e-3, "unit": "mm"},
                    },
                    "LOADED": {
                        "axis": "x",
                        "at": {"value": 10.0, "unit": "mm"},
                        "tolerance": {"value": 1e-3, "unit": "mm"},
                    },
                },
                "constraints": [{"node_set": "FIXED", "dofs": [1, 2, 3]}],
                "loads": [
                    {
                        "node_set": "LOADED",
                        "dof": 1,
                        "total_force": {"value": 10.0, "unit": "N"},
                    }
                ],
            },
        },
    )
    result = adapter.run(context)
    assert calls == ["C3D10", "C3D4"]
    assert result.metadata["element_order_fallback"] == "C3D10->C3D4"
    assert "max_von_mises_stress" in result.metrics


def test_blender_milestone_mode_generates_four_inspection_views() -> None:
    script = generate_blender_script(
        input_filename="assembly.glb",
        output_filename="render.png",
        mode="milestone",
        engine="BLENDER_EEVEE_NEXT",
        samples=16,
        resolution_x=640,
        resolution_y=480,
        camera_distance_m=0.5,
        camera_elevation_deg=25.0,
        cutaway_axis="z",
        explode_factor=0.35,
    )
    assert "render-milestone-front-iso.png" in script
    assert "render-milestone-rear-iso.png" in script
    assert "render-milestone-top.png" in script
    assert "render-milestone-cutaway.png" in script
    assert "rendered_view_count" in script


def test_geometry_interference_distinguishes_flush_hollow_and_overlap() -> None:
    box_a = _box_geometry((0.0, 0.0, 0.0), (10.0, 10.0, 10.0), "mm")
    box_flush = _box_geometry((10.0, 0.0, 0.0), (20.0, 10.0, 10.0), "mm")
    box_overlap = _box_geometry((9.5, 0.0, 0.0), (20.0, 10.0, 10.0), "mm")
    box_buried = _box_geometry((3.0, 3.0, 3.0), (7.0, 7.0, 7.0), "mm")

    # Flush mating face must NOT false-positive.
    assert not meshes_interfere(box_a, box_flush)
    # Penetrating overlap MUST be caught.
    assert meshes_interfere(box_a, box_overlap)
    # Completely buried solid inside solid block MUST be caught.
    assert meshes_interfere(box_a, box_buried)
    # 100% coincident duplicate solid MUST be caught.
    assert meshes_interfere(
        box_a, _box_geometry((0.0, 0.0, 0.0), (10.0, 10.0, 10.0), "mm")
    )

    # Hollow enclosure with internal PCB sitting cleanly in cavity must NOT false-positive.
    enclosure = _hollow_box_geometry((0.0, 0.0, 0.0), (40.0, 40.0, 20.0), wall=2.0)
    pcb_inside = _box_geometry((5.0, 5.0, 5.0), (35.0, 35.0, 7.0), "mm")
    assert not meshes_interfere(enclosure, pcb_inside)


def test_geometry_hollowness_wall_thickness_metrics() -> None:
    solid_brick = _box_geometry((0.0, 0.0, 0.0), (50.0, 50.0, 30.0), "mm")
    hollow_shell = _hollow_box_geometry((0.0, 0.0, 0.0), (50.0, 50.0, 30.0), wall=2.0)

    brick_metrics = measure(solid_brick)
    shell_metrics = measure(hollow_shell)

    assert brick_metrics["solid_fill_ratio"]["value"] == pytest.approx(1.0)
    assert brick_metrics["effective_wall_thickness"]["value"] > 10.0
    assert shell_metrics["solid_fill_ratio"]["value"] < 0.35
    # Closed thin shell effective thickness 2*V/A stays near the 2 mm nominal wall.
    assert 1.5 <= shell_metrics["effective_wall_thickness"]["value"] <= 2.5


def test_geometry_worker_kinematic_sweep_rf_keepout_and_hollowness(
    tmp_path: Path,
) -> None:
    enclosure = _hollow_box_geometry((0.0, 0.0, 0.0), (60.0, 60.0, 30.0), wall=2.0)
    brick_lid = _box_geometry((0.0, 0.0, 30.0), (60.0, 60.0, 50.0), "mm")
    hinge_arm = _box_geometry((70.0, 0.0, 0.0), (90.0, 4.0, 4.0), "mm")
    # Post sits at 45 deg along hinge arc around pivot (70, 0, 0), radius ~15 mm: (70+10.6, 10.6)
    post = _box_geometry((79.0, 9.0, 0.0), (83.0, 13.0, 10.0), "mm")
    antenna = _box_geometry((10.0, 10.0, 5.0), (15.0, 15.0, 7.0), "mm")
    battery = _box_geometry((14.0, 10.0, 5.0), (25.0, 20.0, 12.0), "mm")

    leaf_paths: dict[str, str] = {}
    for name, geom in (
        ("enclosure", enclosure),
        ("brick_lid", brick_lid),
        ("hinge_arm", hinge_arm),
        ("post", post),
        ("antenna", antenna),
        ("battery", battery),
    ):
        p = tmp_path / f"{name}.mesh.json"
        geom.write(p)
        leaf_paths[name] = str(p)

    report_path = tmp_path / "geometry-check.json"
    report = run_geometry_worker(
        {
            "mesh_path": leaf_paths["enclosure"],
            "root_node": "assembly",
            "node_geometries": {"assembly": leaf_paths["enclosure"], **leaf_paths},
            "leaf_geometries": leaf_paths,
            "report_path": str(report_path),
            "kinematic_sweeps": [
                {
                    "node_id": "hinge_arm",
                    "pivot": [70.0, 0.0, 0.0],
                    "axis": [0.0, 0.0, 1.0],
                    "start_angle_deg": 0.0,
                    "end_angle_deg": 90.0,
                    "steps": 5,
                    "against": ["post"],
                }
            ],
            "rf_keepout_zones": [
                {
                    "name": "ant-keepout",
                    "min": [8.0, 8.0, 3.0],
                    "max": [18.0, 18.0, 10.0],
                    "allowed_nodes": ["antenna"],
                }
            ],
            "max_effective_wall_thickness": {"value": 4.0, "unit": "mm"},
            "hollowness_nodes": ["enclosure", "brick_lid"],
            "requirements": [],
        }
    )

    # Antenna and battery overlap directly at x in [14, 15].
    assert report["metrics"]["interference_pair_count"]["value"] == 1
    assert report["interference_pairs"][0]["node_a"] == "antenna"
    assert report["interference_pairs"][0]["node_b"] == "battery"

    # Hinge arm collides with post at mid-travel u=0.5 (45 deg).
    assert report["metrics"]["kinematic_sweep_interference_count"]["value"] >= 1
    assert any(
        item["moving_node"] == "hinge_arm" and item["target_node"] == "post"
        for item in report["kinematic_sweep_interferences"]
    )

    # Battery intrudes into ant-keepout while allowed antenna does not trigger a violation.
    assert report["metrics"]["rf_keepout_violation_count"]["value"] == 1
    assert report["rf_keepout_violations"] == [
        {"zone": "ant-keepout", "node_id": "battery", "method": "mesh_intersection"}
    ]

    # Solid brick lid fails hollowness audit while 2 mm hollow enclosure passes.
    assert report["metrics"]["wall_thickness_flag_count"]["value"] == 1
    assert [row["node_id"] for row in report["hollowness_audit"]] == ["brick_lid"]


def test_geometry_check_adapter_evaluates_defect_gate_requirements(
    tmp_path: Path,
) -> None:
    part_a = Node(id="part_a", kind=NodeKind.PART)
    part_b = Node(id="part_b", kind=NodeKind.PART)
    root = Node(
        id="asm",
        kind=NodeKind.ASSEMBLY,
        children=[part_a, part_b],
        requirements=[
            Requirement(
                id="zero-interference",
                description="No static part overlaps",
                metric="interference_pair_count",
                operator=ComparisonOperator.EQ,
                target=Quantity(value=0.0, unit="count"),
            ),
            Requirement(
                id="rf-clear",
                description="No RF keepout intrusions",
                metric="rf_keepout_violation_count",
                operator=ComparisonOperator.EQ,
                target=Quantity(value=0.0, unit="count"),
            ),
        ],
    )
    spine = Spine(project=Project(name="clean-asm"), root=root)
    built = BuiltNode(
        node=root,
        children=[
            BuiltNode(
                node=part_a,
                geometry=_box_geometry((0.0, 0.0, 0.0), (10.0, 10.0, 10.0), "mm"),
            ),
            BuiltNode(
                node=part_b,
                geometry=_box_geometry((10.0, 0.0, 0.0), (20.0, 10.0, 10.0), "mm"),
            ),
        ],
    )
    run_dir = tmp_path / "runs" / "geom-1"
    run_dir.mkdir(parents=True)
    adapter = GeometryCheckAdapter()
    result = adapter.run(
        AdapterContext(
            project_dir=tmp_path,
            spine=spine,
            run_dir=run_dir,
            build=built,
            parameters={
                "rf_keepout_zones": [
                    {
                        "name": "ant-zone",
                        "min": [30.0, 0.0, 0.0],
                        "max": [40.0, 10.0, 10.0],
                        "allowed_nodes": [],
                    }
                ]
            },
        )
    )
    assert [r.status.value for r in result.requirement_results] == ["pass", "pass"]
    assert result.metrics["interference_pair_count"].value == 0
    assert result.metrics["rf_keepout_violation_count"].value == 0
