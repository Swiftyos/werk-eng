"""Comprehensive tests for upgraded FEA selectors, loads, preflight, surface extraction,
CalculiX spatial/field export, material resolution, CLI, and MCP tool registration."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
from pathlib import Path
from typing import Any

import pytest
import yaml
from eng_core.adapters.base import AdapterContext, AdapterError
from eng_core.adapters.calculix_adapter import StructuralAnalysisAdapter
from eng_core.adapters.calculix_mesh import (
    build_static_case,
    extract_boundary_surface,
    parse_gmsh_msh2_ascii,
    preflight_static_case,
    static_case_lines,
)
from eng_core.adapters.runtime import ExecutionOutcome, ExecutionRuntime, make_artifact
from eng_core.fea import resolve_fea_material
from eng_core.models import Artifact, Spine


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _cube_msh2_text() -> str:
    """A 100x100x100 mm cube split into 5 C3D4 tetrahedra (8 corner nodes) with PhysicalNames.

    Nodes:
      1: (0,   0,   0)
      2: (100, 0,   0)
      3: (100, 100, 0)
      4: (0,   100, 0)
      5: (0,   0,   100)
      6: (100, 0,   100)
      7: (100, 100, 100)
      8: (0,   100, 100)

    5-tet decomposition of a cube:
      1: (1, 2, 3, 6)
      2: (1, 3, 4, 8)
      3: (1, 5, 6, 8)
      4: (3, 6, 7, 8)
      5: (1, 3, 6, 8)  [central tet sharing 4 interior faces with tets 1..4]
    """
    return """$MeshFormat
2.2 0 8
$EndMeshFormat
$PhysicalNames
2
2 10 "BaseFace"
2 20 "TopFace"
$EndPhysicalNames
$Nodes
8
1 0 0 0
2 100 0 0
3 100 100 0
4 0 100 0
5 0 0 100
6 100 0 100
7 100 100 100
8 0 100 100
$EndNodes
$Elements
9
1 2 2 10 1 1 2 3
2 2 2 10 1 1 3 4
3 2 2 20 2 5 6 7
4 2 2 20 2 5 7 8
5 4 2 1 1 1 2 3 6
6 4 2 1 1 1 3 4 8
7 4 2 1 1 1 5 6 8
8 4 2 1 1 3 6 7 8
9 4 2 1 1 1 3 6 8
$EndElements
"""


def _disconnected_two_tet_msh2_text() -> str:
    """Two disconnected C3D4 tetrahedra (component A at x in [0,10], component B at x in [50,60])."""
    return """$MeshFormat
2.2 0 8
$EndMeshFormat
$Nodes
8
1 0 0 0
2 10 0 0
3 0 10 0
4 0 0 10
5 50 0 0
6 60 0 0
7 50 10 0
8 50 0 10
$EndNodes
$Elements
2
1 4 2 1 1 1 2 3 4
2 4 2 1 2 5 6 7 8
$EndElements
"""


def _make_project_with_mesh_run(tmp_path: Path, msh_text: str) -> tuple[Path, dict[str, str]]:
    project = tmp_path / "fea-proj"
    project.mkdir(parents=True, exist_ok=True)
    spine = {
        "schema_version": 1,
        "project": {"name": "fea-upgrade-test", "default_length_unit": "mm"},
        "root": {"id": "root", "kind": "system"},
        "metadata": {},
    }
    (project / "spine.yaml").write_text(yaml.safe_dump(spine, sort_keys=False), encoding="utf-8")

    mesh_run_id = "mesh-run-001"
    run_dir = project / "runs" / mesh_run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    mesh_path = run_dir / "part.msh"
    mesh_path.write_text(msh_text, encoding="utf-8")
    mesh_art = make_artifact(mesh_path, project, role="mesh-msh", media_type="text/plain")
    manifest = {
        "schema_version": 1,
        "run_id": mesh_run_id,
        "run_type": "solver",
        "adapter": "meshing",
        "adapter_version": "test",
        "status": "succeeded",
        "verification_status": "unverified",
        "project": "fea-upgrade-test",
        "spine_sha256": _sha256(project / "spine.yaml"),
        "source_hashes": {},
        "inputs": [],
        "outputs": [mesh_art.model_dump(mode="json")],
        "metadata": {},
    }
    (run_dir / "run.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return project, {"run_id": mesh_run_id, "sha256": mesh_art.sha256}


# ---------------------------------------------------------------------------
# 1. Geometric selectors & helpful bbox error messages
# ---------------------------------------------------------------------------


def test_geometric_selectors_and_empty_bbox_error() -> None:
    mesh = parse_gmsh_msh2_ascii(_cube_msh2_text())
    case = build_static_case(
        mesh,
        {
            "node_sets": {
                "PLANAR_CLIPPED": {
                    "type": "plane",
                    "axis": "z",
                    "at": 0.0,
                    "tolerance": 1.0,
                    "x": [0.0, 10.0],
                },
                "BOX_SEL": {
                    "type": "box",
                    "x": [90.0, 110.0],
                    "y": [-1.0, 10.0],
                    "z": [90.0, 110.0],
                },
                "SPHERE_SEL": {
                    "type": "sphere",
                    "center": [100.0, 100.0, 100.0],
                    "radius": 5.0,
                },
                "CYL_SEL": {
                    "type": "cylinder",
                    "center": [0.0, 0.0, 0.0],
                    "axis": "z",
                    "radius": 5.0,
                    "height": [0.0, 100.0],
                },
                "PHYS_BASE": {
                    "type": "physical_group",
                    "name": "BaseFace",
                },
                "PHYS_TOP": {
                    "physical_group": "TopFace",
                },
            },
            "constraints": [{"node_set": "PHYS_BASE", "dofs": [1, 2, 3]}],
            "loads": [{"node_set": "PHYS_TOP", "force": [0.0, 0.0, -1000.0]}],
        },
        {},
    )

    assert case.node_sets["PLANAR_CLIPPED"] == (1, 4)
    assert case.node_sets["BOX_SEL"] == (6,)
    assert case.node_sets["SPHERE_SEL"] == (7,)
    assert case.node_sets["CYL_SEL"] == (1, 5)
    assert case.node_sets["PHYS_BASE"] == (1, 2, 3, 4)
    assert case.node_sets["PHYS_TOP"] == (5, 6, 7, 8)

    # Empty selector must raise AdapterError with mesh bbox mm
    with pytest.raises(AdapterError) as exc_info:
        build_static_case(
            mesh,
            {
                "node_sets": {
                    "EMPTY_BOX": {"type": "box", "x": [500.0, 600.0]},
                },
                "constraints": [{"node_set": "EMPTY_BOX", "dofs": [1, 2, 3]}],
                "loads": [{"node_set": "EMPTY_BOX", "force": [0.0, 0.0, -10.0]}],
            },
            {},
        )
    msg = str(exc_info.value)
    assert "selected no nodes" in msg
    assert "mesh bbox mm" in msg
    assert "x=[0.0, 100.0]" in msg
    assert "y=[0.0, 100.0]" in msg
    assert "z=[0.0, 100.0]" in msg


# ---------------------------------------------------------------------------
# 2. Gravity, vector force, and mass_kg loads
# ---------------------------------------------------------------------------


def test_gravity_vector_force_and_mass_kg_loads() -> None:
    mesh = parse_gmsh_msh2_ascii(_cube_msh2_text())
    case = build_static_case(
        mesh,
        {
            "node_sets": {
                "BASE": {"type": "physical_group", "name": "BaseFace"},
                "TOP": {"type": "physical_group", "name": "TopFace"},
            },
            "constraints": [{"node_set": "BASE", "dofs": [1, 2, 3], "label": "Floor"}],
            "gravity": True,
            "loads": [
                {"node_set": "TOP", "force": [200.0, 0.0, -400.0], "label": "Lateral+Down"},
                {"node_set": "TOP", "mass_kg": 100.0, "label": "Payload 100kg"},
            ],
        },
        {},
    )

    assert case.gravity_mm_s2 is not None
    assert math.isclose(case.gravity_mm_s2[2], -9806.65, rel_tol=1e-6)
    # Vector force adds X (+200 N) and Z (-400 N); mass_kg adds Z (-980.665 N)
    assert len(case.loads) == 3
    by_dof: dict[int, float] = {}
    for ld in case.loads:
        by_dof[ld.dof] = by_dof.get(ld.dof, 0.0) + ld.total_force_n
    assert math.isclose(by_dof[1], 200.0, rel_tol=1e-6)
    assert math.isclose(by_dof[3], -400.0 - 100.0 * 9.80665, rel_tol=1e-6)

    inp_lines = "\n".join(static_case_lines(case))
    assert "*DLOAD" in inp_lines
    assert "EALL, GRAV, 9806.6" in inp_lines
    assert "*CLOAD" in inp_lines

    # Gravity-only case (empty loads list) is also valid
    grav_only = build_static_case(
        mesh,
        {
            "node_sets": {"BASE": {"type": "physical_group", "name": "BaseFace"}},
            "constraints": [{"node_set": "BASE", "dofs": [1, 2, 3]}],
            "gravity": [0.0, -9.81, 0.0],
            "loads": [],
        },
        {},
    )
    assert grav_only.gravity_mm_s2 == pytest.approx((0.0, -9810.0, 0.0))


# ---------------------------------------------------------------------------
# 3. Preflight catching disconnected components and unconstrained DOFs
# ---------------------------------------------------------------------------


def test_preflight_catches_disconnected_components_and_unconstrained_dofs() -> None:
    disc_mesh = parse_gmsh_msh2_ascii(_disconnected_two_tet_msh2_text())

    # Only component A constrained, and only DOFs 1 & 2 constrained (DOF 3 missing)
    bad_case = build_static_case(
        disc_mesh,
        {
            "node_sets": {
                "COMP_A": {"type": "box", "x": [0.0, 10.0]},
                "COMP_B": {"type": "box", "x": [50.0, 60.0]},
            },
            "constraints": [{"node_set": "COMP_A", "dofs": [1, 2]}],
            "loads": [{"node_set": "COMP_B", "force": [0.0, 0.0, -100.0]}],
        },
        {},
    )
    report = preflight_static_case(disc_mesh, bad_case)
    assert report["ok"] is False
    assert report["connected_components"] == 2
    assert any("disconnected solid components" in err for err in report["errors"])
    assert any("Translational DOFs [3] are unconstrained" in err for err in report["errors"])

    # Connected cube with all 3 DOFs constrained passes cleanly
    cube_mesh = parse_gmsh_msh2_ascii(_cube_msh2_text())
    good_case = build_static_case(
        cube_mesh,
        {
            "node_sets": {
                "BASE": {"type": "physical_group", "name": "BaseFace"},
                "TOP": {"type": "physical_group", "name": "TopFace"},
            },
            "constraints": [{"node_set": "BASE", "dofs": [1, 2, 3]}],
            "loads": [{"node_set": "TOP", "force": [0.0, 0.0, -500.0]}],
        },
        {},
    )
    ok_report = preflight_static_case(cube_mesh, good_case)
    assert ok_report["ok"] is True
    assert ok_report["errors"] == []
    assert ok_report["connected_components"] == 1


# ---------------------------------------------------------------------------
# 4. Boundary surface extraction with outward normals on a multi-tet mesh
# ---------------------------------------------------------------------------


def test_extract_boundary_surface_outward_normals_on_multi_tet_cube() -> None:
    mesh = parse_gmsh_msh2_ascii(_cube_msh2_text())
    surf_nids, vertices_mm, triangles = extract_boundary_surface(mesh)

    # A cube has 8 corner vertices and 6 quad faces = 12 boundary triangles
    # (the 4 interior faces shared with the central tet must be culled).
    assert len(surf_nids) == 8
    assert len(vertices_mm) == 8 * 3
    assert len(triangles) == 12 * 3

    cx, cy, cz = 50.0, 50.0, 50.0
    for i in range(0, len(triangles), 3):
        i0, i1, i2 = triangles[i], triangles[i + 1], triangles[i + 2]
        p0 = vertices_mm[3 * i0 : 3 * i0 + 3]
        p1 = vertices_mm[3 * i1 : 3 * i1 + 3]
        p2 = vertices_mm[3 * i2 : 3 * i2 + 3]
        e1 = (p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2])
        e2 = (p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2])
        nx = e1[1] * e2[2] - e1[2] * e2[1]
        ny = e1[2] * e2[0] - e1[0] * e2[2]
        nz = e1[0] * e2[1] - e1[1] * e2[0]
        fcx = (p0[0] + p1[0] + p2[0]) / 3.0 - cx
        fcy = (p0[1] + p1[1] + p2[1]) / 3.0 - cy
        fcz = (p0[2] + p1[2] + p2[2]) / 3.0 - cz
        # Outward normal must have positive dot product with vector from cube center to face center
        assert nx * fcx + ny * fcy + nz * fcz > 0.0


# ---------------------------------------------------------------------------
# 5. CalculiX adapter producing fea-field.json with mocked ccx (.dat + .frd)
# ---------------------------------------------------------------------------


class _FakeCcxRuntime(ExecutionRuntime):
    """Fake ExecutionRuntime that writes realistic CalculiX .dat and .frd outputs."""

    def __init__(self, dat_text: str, frd_text: str) -> None:
        super().__init__()
        self._dat_text = dat_text
        self._frd_text = frd_text

    def execute(
        self,
        spec: Any,
        args: list[str],
        *,
        run_dir: Path,
        work_dir: Path,
        backend: str = "auto",
        timeout_seconds: float | None = None,
        docker_command: list[str] | None = None,
        input_hash: str = "",
        env: dict[str, str] | None = None,
    ) -> ExecutionOutcome:
        work_dir.mkdir(parents=True, exist_ok=True)
        (work_dir / "case.dat").write_text(self._dat_text, encoding="utf-8")
        (work_dir / "case.frd").write_text(self._frd_text, encoding="utf-8")
        stdout_path = run_dir / "stdout.log"
        stderr_path = run_dir / "stderr.log"
        stdout_path.write_text("Job finished\n", encoding="utf-8")
        stderr_path.write_text("", encoding="utf-8")
        return ExecutionOutcome(
            available=True,
            succeeded=True,
            backend="native",
            command=["ccx", *args],
            returncode=0,
            stdout="Job finished\n",
            stderr="",
            tool_version="CalculiX 2.21 (mock)",
            input_hash=input_hash,
            duration_seconds=0.05,
            stdout_path=stdout_path,
            stderr_path=stderr_path,
        )


def _sample_dat_and_frd() -> tuple[str, str]:
    dat_text = """
 displacements (vx,vy,vz) for set NALL and time  0.1000000E+01

         1  0.000000E+00  0.000000E+00  0.000000E+00
         2  0.000000E+00  0.000000E+00  0.000000E+00
         3  0.000000E+00  0.000000E+00  0.000000E+00
         4  0.000000E+00  0.000000E+00  0.000000E+00
         5  1.000000E-02  0.000000E+00 -5.000000E-01
         6  1.000000E-02  0.000000E+00 -5.500000E-01
         7  1.000000E-02  0.000000E+00 -6.000000E-01
         8  1.000000E-02  0.000000E+00 -5.200000E-01

 forces (fx,fy,fz) for set BASE and time  0.1000000E+01

 total force (fx,fy,fz) for set BASE and time  0.1000000E+01

        0.000000E+00  0.000000E+00  1.000000E+03
"""
    # CalculiX .frd nodal DISP and STRESS blocks (12-char fixed-width numeric fields)
    disp_rows = [
        (1, 0.0, 0.0, 0.0),
        (2, 0.0, 0.0, 0.0),
        (3, 0.0, 0.0, 0.0),
        (4, 0.0, 0.0, 0.0),
        (5, 0.01, 0.0, -0.50),
        (6, 0.01, 0.0, -0.55),
        (7, 0.01, 0.0, -0.60),
        (8, 0.01, 0.0, -0.52),
    ]
    stress_rows = [
        (1, 0.0, 0.0, -120.0, 0.0, 0.0, 0.0),
        (2, 0.0, 0.0, -90.0, 0.0, 0.0, 0.0),
        (3, 0.0, 0.0, -80.0, 0.0, 0.0, 0.0),
        (4, 0.0, 0.0, -70.0, 0.0, 0.0, 0.0),
        (5, 0.0, 0.0, -50.0, 0.0, 0.0, 0.0),
        (6, 0.0, 0.0, -45.0, 0.0, 0.0, 0.0),
        (7, 0.0, 0.0, -40.0, 0.0, 0.0, 0.0),
        (8, 0.0, 0.0, -35.0, 0.0, 0.0, 0.0),
    ]
    frd_lines = [" -4  DISP        4    1"]
    for nid, ux, uy, uz in disp_rows:
        frd_lines.append(f" -1{nid:10d}{ux:12.5E}{uy:12.5E}{uz:12.5E}")
    frd_lines.append(" -3")
    frd_lines.append(" -4  STRESS      6    1")
    for nid, sxx, syy, szz, sxy, syz, sxz in stress_rows:
        frd_lines.append(
            f" -1{nid:10d}{sxx:12.5E}{syy:12.5E}{szz:12.5E}{sxy:12.5E}{syz:12.5E}{sxz:12.5E}"
        )
    frd_lines.append(" -3")
    return dat_text, "\n".join(frd_lines) + "\n"


def test_calculix_adapter_produces_fea_field_json_with_mock_ccx(tmp_path: Path) -> None:
    project, mesh_ref = _make_project_with_mesh_run(tmp_path, _cube_msh2_text())
    dat_text, frd_text = _sample_dat_and_frd()
    adapter = StructuralAnalysisAdapter(runtime=_FakeCcxRuntime(dat_text, frd_text))

    run_dir = project / "runs" / "fea-run-001"
    run_dir.mkdir(parents=True, exist_ok=True)
    spine = Spine.model_validate(
        yaml.safe_load((project / "spine.yaml").read_text(encoding="utf-8"))
    )
    context = AdapterContext(
        project_dir=project,
        run_dir=run_dir,
        spine=spine,
        parameters={
            "analysis_type": "static",
            "mesh_artifact": mesh_ref,
            "material_name": "EN 10025 S235JR Structural Carbon Steel",
            "youngs_modulus": {"value": 210000.0, "unit": "MPa"},
            "poissons_ratio": 0.30,
            "density": {"value": 7850.0, "unit": "kg/m**3"},
            "yield_strength": {"value": 235.0, "unit": "MPa"},
            "required_safety_factor": 1.5,
            "case_label": "Compression 1kN",
            "static_case": {
                "node_sets": {
                    "BASE": {"type": "physical_group", "name": "BaseFace"},
                    "TOP": {"type": "physical_group", "name": "TopFace"},
                },
                "constraints": [{"node_set": "BASE", "dofs": [1, 2, 3], "label": "Base"}],
                "loads": [{"node_set": "TOP", "force": [0.0, 0.0, -1000.0], "label": "1kN Down"}],
            },
        },
    )

    result = adapter.run(context)
    field_arts = [a for a in result.artifacts if a.role == "fea-field"]
    assert len(field_arts) == 1
    field_path = project / field_arts[0].path
    assert field_path.is_file()

    payload = json.loads(field_path.read_text(encoding="utf-8"))
    assert payload["schema_version"] == 1
    assert payload["case_label"] == "Compression 1kN"

    # Mesh surface geometry
    mesh_obj = payload["mesh"]
    assert len(mesh_obj["vertices_mm"]) == 8 * 3
    assert len(mesh_obj["triangles"]) == 12 * 3

    # Per-surface-node fields
    fields_obj = payload["fields"]
    assert len(fields_obj["displacements_mm"]) == 8 * 3
    assert len(fields_obj["von_mises_mpa"]) == 8
    assert max(fields_obj["von_mises_mpa"]) == pytest.approx(120.0, rel=1e-4)

    # Annotations with surface_node_indices
    load_anns = payload["annotations"]["loads"]
    constr_anns = payload["annotations"]["constraints"]
    assert len(load_anns) == 1
    assert len(load_anns[0]["surface_node_indices"]) == 4
    assert len(constr_anns) == 1
    assert len(constr_anns[0]["surface_node_indices"]) == 4

    # Summary spatial diagnostics & equilibrium
    summary = payload["summary"]
    assert summary["peak_stress_mpa"] == pytest.approx(120.0, rel=1e-4)
    assert summary["p99_stress_mpa"] > 0.0
    assert summary["strength_used_pct"] == pytest.approx(100.0 * 120.0 / 235.0, abs=0.05)
    assert len(summary["top_hotspots"]) >= 1
    assert summary["top_hotspots"][0]["node_id"] == 1
    assert summary["reaction_force_n"] == pytest.approx([0.0, 0.0, 1000.0], abs=1e-3)
    assert summary["equilibrium_error_pct"] == pytest.approx(0.0, abs=1e-3)


# ---------------------------------------------------------------------------
# 6. resolve_fea_material for standard catalog aliases & custom dict
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("mat_key", "expected_e_mpa", "expected_sy_mpa"),
    [
        ("s235jr", 210000.0, 235.0),
        ("astm-a36", 200000.0, 250.0),
        ("astm-a500-b", 200000.0, 317.0),
        ("aluminum-6061-t6", 68900.0, 276.0),
    ],
)
def test_resolve_fea_material_standard_materials(
    tmp_path: Path, mat_key: str, expected_e_mpa: float, expected_sy_mpa: float
) -> None:
    resolved = resolve_fea_material(mat_key, tmp_path)
    assert resolved["youngs_modulus"]["unit"] == "MPa"
    assert resolved["yield_strength"]["unit"] == "MPa"
    assert resolved["youngs_modulus"]["value"] == pytest.approx(expected_e_mpa, rel=0.05)
    assert resolved["yield_strength"]["value"] == pytest.approx(expected_sy_mpa, rel=0.05)
    assert 0.0 < resolved["poissons_ratio"] < 0.5


def test_resolve_fea_material_custom_dict_and_unknown_error(tmp_path: Path) -> None:
    custom = resolve_fea_material(
        {
            "material_name": "Ti-6Al-4V",
            "youngs_modulus": {"value": 113800.0, "unit": "MPa"},
            "poissons_ratio": 0.34,
            "density": {"value": 4430.0, "unit": "kg/m**3"},
            "yield_strength": {"value": 880.0, "unit": "MPa"},
        },
        tmp_path,
    )
    assert custom["material_name"] == "Ti-6Al-4V"
    assert custom["youngs_modulus"]["value"] == 113800.0
    assert custom["poissons_ratio"] == 0.34
    assert custom["yield_strength"]["value"] == 880.0

    with pytest.raises(AdapterError, match="Unknown FEA material"):
        resolve_fea_material("unobtainium-999", tmp_path)


# ---------------------------------------------------------------------------
# 7. eng_mcp tool registration for eng_fea_preflight, eng_fea_run, eng_fea_sweep
# ---------------------------------------------------------------------------


def test_eng_mcp_fea_tools_registered() -> None:
    from eng_mcp import server as mcp_server

    tools = asyncio.run(mcp_server.mcp.list_tools())
    tool_names = {tool.name for tool in tools}
    assert "eng_fea_preflight" in tool_names
    assert "eng_fea_run" in tool_names
    assert "eng_fea_sweep" in tool_names


# ---------------------------------------------------------------------------
# 8. fea_cli --request dispatch for preflight, run, and sweep
# ---------------------------------------------------------------------------


def test_fea_cli_dispatches_preflight_run_and_sweep(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from eng_core import fea_cli

    calls: list[tuple[str, dict[str, Any]]] = []

    class _FakeService:
        def __init__(self, project_dir: Path) -> None:
            self.project_dir = project_dir

        def __enter__(self) -> _FakeService:
            return self

        def __exit__(self, *_args: Any) -> None:
            return None

        def fea_preflight(self, **kwargs: Any) -> dict[str, Any]:
            calls.append(("preflight", kwargs))
            return {"ok": True, "op": "preflight"}

        def fea_run(self, **kwargs: Any) -> dict[str, Any]:
            calls.append(("run", kwargs))
            return {"ok": True, "op": "run"}

        def fea_sweep(self, **kwargs: Any) -> dict[str, Any]:
            calls.append(("sweep", kwargs))
            return {"ok": True, "op": "sweep"}

    monkeypatch.setattr(fea_cli, "EngineeringService", _FakeService)

    for op, payload in (
        ("preflight", {"operation": "preflight", "project_path": str(tmp_path), "static_case": {}}),
        ("run", {"operation": "run", "project_path": str(tmp_path), "static_case": {}, "material": "astm-a36"}),
        ("sweep", {"operation": "sweep", "project_path": str(tmp_path), "base_static_case": {}, "cases": [{"label": "C1"}]}),
    ):
        req_file = tmp_path / f"{op}.json"
        req_file.write_text(json.dumps(payload), encoding="utf-8")
        rc = fea_cli.main(["--request", str(req_file)])
        assert rc == 0
        out = json.loads(capsys.readouterr().out)
        assert out == {"ok": True, "op": op}

    assert [c[0] for c in calls] == ["preflight", "run", "sweep"]
    assert calls[1][1]["material"] == "astm-a36"


# ---------------------------------------------------------------------------
# Item 3: convert_c3d10_to_c3d4 contiguous node-ID renumbering
# ---------------------------------------------------------------------------


def test_convert_c3d10_to_c3d4_compacts_node_ids_contiguously_and_remaps_sets() -> None:
    from eng_core.adapters.calculix_mesh import (
        GmshElement,
        GmshMesh,
        convert_c3d10_to_c3d4,
        render_calculix_include,
    )

    # Non-contiguous corner IDs (2, 7, 15, 22, 30) interleaved with midside IDs
    nodes = {
        1: (50.0, 0.0, 0.0),    # midside
        2: (0.0, 0.0, 0.0),     # corner -> 1
        3: (50.0, 50.0, 0.0),   # midside
        4: (0.0, 50.0, 0.0),    # midside
        5: (0.0, 0.0, 50.0),    # midside
        6: (50.0, 0.0, 50.0),   # midside
        7: (100.0, 0.0, 0.0),   # corner -> 2
        8: (0.0, 50.0, 50.0),   # midside
        9: (50.0, 50.0, 50.0),  # midside
        10: (100.0, 50.0, 50.0),  # midside
        11: (50.0, 100.0, 50.0),  # midside
        12: (50.0, 50.0, 100.0),  # midside
        15: (0.0, 100.0, 0.0),  # corner -> 3
        22: (0.0, 0.0, 100.0),  # corner -> 4
        30: (100.0, 100.0, 100.0),  # corner -> 5
    }
    elements = (
        GmshElement(1, 11, (1, 1), (2, 7, 15, 22, 1, 3, 4, 5, 6, 8)),
        GmshElement(2, 11, (1, 1), (7, 15, 22, 30, 3, 8, 6, 10, 11, 12)),
    )
    mesh = GmshMesh(
        nodes=nodes,
        elements=elements,
        physical_groups={"Base": (2, 7, 15, 1, 3), "MidOnly": (1, 3, 4)},
    )

    # Single-arg compatibility
    c3d4_only = convert_c3d10_to_c3d4(mesh)
    assert list(sorted(c3d4_only.nodes.keys())) == [1, 2, 3, 4, 5]
    assert c3d4_only.nodes[1] == (0.0, 0.0, 0.0)
    assert c3d4_only.nodes[5] == (100.0, 100.0, 100.0)
    assert all(el.element_type == 4 and len(el.nodes) == 4 for el in c3d4_only.solid_elements)
    assert c3d4_only.solid_elements[0].nodes == (1, 2, 3, 4)
    assert c3d4_only.solid_elements[1].nodes == (2, 3, 4, 5)
    assert c3d4_only.physical_groups == {"Base": (1, 2, 3)}

    # With explicit node_sets remapping & dropping unreferenced midside nodes
    c3d4_mesh, remapped_sets = convert_c3d10_to_c3d4(
        mesh,
        node_sets={
            "FIX": [2, 1, 7, 3, 15],
            "LOAD": [22, 12, 30],
            "DROPPED_MIDSIDE_ONLY": [1, 4, 9],
        },
    )
    assert list(sorted(c3d4_mesh.nodes.keys())) == [1, 2, 3, 4, 5]
    assert remapped_sets == {"FIX": (1, 2, 3), "LOAD": (4, 5)}

    inc_text = render_calculix_include(c3d4_mesh, remapped_sets)
    assert "*ELEMENT, TYPE=C3D4, ELSET=EALL" in inc_text
    assert "1, 1, 2, 3, 4" in inc_text
    assert "2, 2, 3, 4, 5" in inc_text
    assert "*NSET, NSET=FIX\n1, 2, 3" in inc_text
    assert "*NSET, NSET=LOAD\n4, 5" in inc_text
    # Ensure no node ID > nk (5) appears in *NODE or *NSET
    nk = len(c3d4_mesh.nodes)
    assert max(c3d4_mesh.nodes.keys()) == nk == 5


# ---------------------------------------------------------------------------
# Item 2: Multi-part STEP boolean union for FEA (parts: list[str] | None)
# ---------------------------------------------------------------------------


class _FakeGmshOcc:
    def __init__(self, volumes: list[tuple[int, int]], names: dict[tuple[int, int], str]) -> None:
        self.volumes = list(volumes)
        self.names = dict(names)
        self.imported: list[str] = []
        self.removed: list[list[tuple[int, int]]] = []
        self.fused: list[tuple[list[tuple[int, int]], list[tuple[int, int]], bool, bool]] = []
        self.sync_count = 0

    def importShapes(self, path: str) -> list[tuple[int, int]]:
        self.imported.append(path)
        return list(self.volumes)

    def remove(self, entities: list[tuple[int, int]], recursive: bool = True) -> None:
        self.removed.append(list(entities))
        to_remove = set(entities)
        self.volumes = [v for v in self.volumes if v not in to_remove]

    def fuse(
        self,
        objectDimTags: list[tuple[int, int]],
        toolDimTags: list[tuple[int, int]],
        removeObject: bool = True,
        removeTool: bool = True,
    ) -> tuple[list[tuple[int, int]], list[Any]]:
        self.fused.append((list(objectDimTags), list(toolDimTags), removeObject, removeTool))
        fused_vol = [(3, 99)]
        self.volumes = list(fused_vol)
        return fused_vol, []

    def synchronize(self) -> None:
        self.sync_count += 1


class _FakeGmsh:
    def __init__(self, volumes: list[tuple[int, int]], names: dict[tuple[int, int], str]) -> None:
        self.occ = _FakeGmshOcc(volumes, names)
        self.options: dict[str, float] = {}
        self.generated_dims: list[int] = []
        self.written: list[str] = []
        self.initialized = False
        self.finalized = False

        parent = self

        class _Option:
            def setNumber(self, key: str, val: float) -> None:
                parent.options[key] = val

        class _Mesh:
            def generate(self, dim: int) -> None:
                parent.generated_dims.append(dim)

        class _Model:
            occ = parent.occ
            mesh = _Mesh()

            def getEntities(self, dim: int = -1) -> list[tuple[int, int]]:
                return [v for v in parent.occ.volumes if dim == -1 or v[0] == dim]

            def getEntityName(self, dim: int, tag: int) -> str:
                return parent.occ.names.get((dim, tag), "")

        self.option = _Option()
        self.model = _Model()

    def initialize(self) -> None:
        self.initialized = True

    def write(self, path: str) -> None:
        self.written.append(path)
        Path(path).write_text(_cube_msh2_text(), encoding="utf-8")

    def finalize(self) -> None:
        self.finalized = True


def test_prepare_gmsh_occ_solids_union_all_and_part_filter(tmp_path: Path) -> None:
    from eng_core.adapters.calculix_mesh import mesh_step_to_msh2, prepare_gmsh_occ_solids

    step_path = tmp_path / "assembly.step"
    step_path.write_text("ISO-10303-21;", encoding="utf-8")

    vols = [(3, 1), (3, 2), (3, 3)]
    names = {
        (3, 1): "Open CASCADE STEP/upright_left",
        (3, 2): "Open CASCADE STEP/spotter_left",
        (3, 3): "Open CASCADE STEP/jcup_right",
    }

    # Case A: union_solids=True with parts=None fuses all 3 volumes
    gmsh_all = _FakeGmsh(vols, names)
    out_vols = prepare_gmsh_occ_solids(gmsh_all, step_path, parts=None, union_solids=True)
    assert out_vols == [(3, 99)]
    assert gmsh_all.occ.removed == []
    assert gmsh_all.occ.fused == [([(3, 1)], [(3, 2), (3, 3)], True, True)]
    assert gmsh_all.occ.sync_count >= 2

    # Case B: parts filter removes unselected volume and fuses selected 2 volumes
    gmsh_sel = _FakeGmsh(vols, names)
    msh_out = tmp_path / "sel.msh"
    info = mesh_step_to_msh2(
        step_path,
        msh_out,
        mesh_size_mm=12.0,
        parts=["upright_left", "spotter_left"],
        gmsh_module=gmsh_sel,
    )
    assert info["volume_count"] == 1
    assert gmsh_sel.occ.removed == [[(3, 3)]]
    assert gmsh_sel.occ.fused == [([(3, 1)], [(3, 2)], True, True)]
    assert gmsh_sel.generated_dims == [3]
    assert msh_out.is_file()
    assert gmsh_sel.initialized and gmsh_sel.finalized

    # Case C: unknown part name raises AdapterError
    gmsh_bad = _FakeGmsh(vols, names)
    with pytest.raises(AdapterError, match="No STEP volumes matched"):
        prepare_gmsh_occ_solids(gmsh_bad, step_path, parts=["nonexistent_part"])


# ---------------------------------------------------------------------------
# Item 4 (backend): featured & case_key metadata on fea-field.json
# ---------------------------------------------------------------------------


def test_calculix_adapter_writes_featured_and_case_key_to_fea_field(tmp_path: Path) -> None:
    from eng_core.adapters.calculix_adapter import slugify_case_key

    assert slugify_case_key("200 kg Spotter Drop (400mm)") == "200-kg-spotter-drop-400mm"
    assert slugify_case_key(None) == "static-fea"

    project, mesh_ref = _make_project_with_mesh_run(tmp_path, _cube_msh2_text())
    spine = Spine.model_validate(yaml.safe_load((project / "spine.yaml").read_text()))

    dat_stub, frd_stub = _sample_dat_and_frd()
    adapter = StructuralAnalysisAdapter(runtime=_FakeCcxRuntime(dat_stub, frd_stub))
    run_dir = project / "runs" / "fea-featured-001"
    run_dir.mkdir(parents=True, exist_ok=True)
    ctx = AdapterContext(
        project_dir=project,
        run_dir=run_dir,
        spine=spine,
        parameters={
            "mesh_artifact": mesh_ref,
            "youngs_modulus": {"value": 200.0, "unit": "GPa"},
            "poissons_ratio": 0.3,
            "density": {"value": 7850.0, "unit": "kg/m**3"},
            "yield_strength": {"value": 250.0, "unit": "MPa"},
            "case_label": "Spotter Drop 200 kg",
            "featured": False,
            "case_key": "spotter-drop-200kg",
            "static_case": {
                "node_sets": {
                    "BASE": {"type": "plane", "axis": "z", "at": 0.0, "tolerance": 0.5},
                    "TOP": {"type": "plane", "axis": "z", "at": 100.0, "tolerance": 0.5},
                },
                "constraints": [{"node_set": "BASE", "dofs": [1, 2, 3]}],
                "loads": [{"node_set": "TOP", "mass_kg": 200.0}],
            },
        },
    )
    result = adapter.run(ctx)
    field_path = run_dir / "fea-field.json"
    assert field_path.is_file()
    payload = json.loads(field_path.read_text(encoding="utf-8"))
    assert payload["featured"] is False
    assert payload["case_key"] == "spotter-drop-200kg"
    assert payload["summary"]["featured"] is False
    assert payload["summary"]["case_key"] == "spotter-drop-200kg"
    assert result.metadata["featured"] is False
    assert result.metadata["case_key"] == "spotter-drop-200kg"


# ---------------------------------------------------------------------------
# Item 6: Native drop_height_mm impact load helper inside run_fea
# ---------------------------------------------------------------------------


def test_compute_drop_impact_load_energy_balance() -> None:
    from eng_core.fea import compute_drop_impact_load

    # Explicit delta_structure_mm + default contact_compliance_mm=1.5
    res = compute_drop_impact_load(
        mass_kg=200.0,
        drop_height_mm=400.0,
        delta_structure_mm=2.5,
        contact_compliance_mm=1.5,
    )
    expected_delta_st = 4.0
    expected_dlf = 1.0 + math.sqrt(1.0 + 2.0 * 400.0 / expected_delta_st)
    assert math.isclose(res["delta_st_mm"], expected_delta_st, rel_tol=1e-6)
    assert math.isclose(res["dlf"], expected_dlf, rel_tol=1e-6)
    assert math.isclose(res["equivalent_mass_kg"], 200.0 * expected_dlf, rel_tol=1e-4)

    # Series stiffness springs (structure + impactor + contact)
    res2 = compute_drop_impact_load(
        mass_kg=100.0,
        drop_height_mm=300.0,
        structure_stiffness_n_per_mm=1000.0,
        impactor_stiffness_n_per_mm=2000.0,
        contact_compliance_mm=1.0,
    )
    f_stat = 100.0 * 9.80665
    d_st = f_stat / 1000.0 + f_stat / 2000.0 + 1.0
    dlf2 = 1.0 + math.sqrt(1.0 + 2.0 * 300.0 / d_st)
    assert math.isclose(res2["delta_st_mm"], d_st, rel_tol=1e-5)
    assert math.isclose(res2["dlf"], dlf2, rel_tol=1e-5)

    with pytest.raises(ValueError):
        compute_drop_impact_load(mass_kg=-10.0, drop_height_mm=100.0)
    with pytest.raises(ValueError):
        compute_drop_impact_load(mass_kg=10.0, drop_height_mm=-5.0)
    with pytest.raises(ValueError):
        compute_drop_impact_load(mass_kg=10.0, drop_height_mm=50.0, contact_compliance_mm=0.0)


def test_run_fea_drop_height_auto_calibration_and_summary(tmp_path: Path) -> None:
    from eng_core.fea import run_fea

    project, mesh_ref = _make_project_with_mesh_run(tmp_path, _cube_msh2_text())
    manifest_path = project / "runs" / mesh_ref["run_id"] / "run.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["metadata"] = {"element_order": 1, "mesh_size_mm": 15.0, "parts": ["spotter"]}
    manifest["inputs"] = [{"path": "artifacts/part.step", "sha256": "abc"}]
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    recorded_calls: list[dict[str, Any]] = []

    class _FakeService:
        project_dir = project

        def run(self, adapter: str, *, backend: str = "auto", parameters: dict[str, Any] | None = None, force_build: bool = False) -> dict[str, Any]:
            recorded_calls.append({"adapter": adapter, "parameters": parameters})
            idx = len(recorded_calls)
            return {
                "run_id": f"fea-run-{idx}",
                "status": "succeeded",
                "metrics": {"max_displacement": {"value": 2.5 if idx == 1 else 37.9, "unit": "mm"}},
                "metadata": {
                    "spatial_summary": {
                        "max_displacement_mm": 2.5 if idx == 1 else 37.9,
                        "peak_stress_mpa": 15.0 if idx == 1 else 227.0,
                        "featured": parameters.get("featured", True) if parameters else True,
                        "case_key": parameters.get("case_key") if parameters else None,
                    },
                    "preflight": {"ok": True},
                },
                "artifacts": [],
            }

    out = run_fea(
        _FakeService(),  # type: ignore[arg-type]
        static_case={
            "node_sets": {"BASE": {"z_max": 0.5}, "TOP": {"z_min": 99.5}},
            "constraints": [{"node_set": "BASE", "dofs": [1, 2, 3]}],
            "loads": [{"node_set": "TOP", "mass_kg": 200.0, "drop_height_mm": 400.0}],
        },
        material="astm-a36",
        case_label="Barbell Drop",
        step_file="artifacts/part.step",
        parts=["spotter"],
        featured=True,
        case_key="barbell-drop",
    )

    assert len(recorded_calls) == 2
    cal_params = recorded_calls[0]["parameters"]
    final_params = recorded_calls[1]["parameters"]

    assert cal_params["featured"] is False
    assert cal_params["static_case"]["loads"][0]["mass_kg"] == 200.0
    assert "drop_height_mm" not in cal_params["static_case"]["loads"][0]

    expected_dlf = 1.0 + math.sqrt(1.0 + 2.0 * 400.0 / (2.5 + 1.5))
    expected_eq_mass = round(200.0 * expected_dlf, 4)
    final_load = final_params["static_case"]["loads"][0]
    assert math.isclose(final_load["mass_kg"], expected_eq_mass, rel_tol=1e-4)
    assert "drop_height_mm" not in final_load
    assert f"200 kg drop from 400 mm ({expected_dlf:.1f}x impact)" == final_load["label"]
    assert final_params["featured"] is True
    assert final_params["case_key"] == "barbell-drop"

    assert "drop_impact_summary" in out
    assert out["drop_impact_summary"]["calibration_run_id"] == "fea-run-1"
    assert math.isclose(out["drop_impact_summary"]["dlf"], expected_dlf, rel_tol=1e-5)
    assert math.isclose(out["drop_impact_summary"]["equivalent_mass_kg"], expected_eq_mass, rel_tol=1e-4)


# ---------------------------------------------------------------------------
# Item 5: cad_build helper & CLI/MCP tool
# ---------------------------------------------------------------------------


def test_cad_build_merges_overrides_exports_and_optionally_saves_spine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sys
    import types
    from eng_core.service import EngineeringService

    project = tmp_path / "cad-proj"
    (project / "scripts").mkdir(parents=True)
    spine = {
        "schema_version": 1,
        "project": {"name": "demo_bracket", "default_length_unit": "mm"},
        "root": {
            "id": "demo_assembly",
            "kind": "assembly",
            "children": [
                {
                    "id": "bracket",
                    "kind": "part",
                    "source": {
                        "script": "scripts/bracket.py",
                        "entrypoint": "build",
                        "length_unit": "mm",
                    },
                    "parameters": {
                        "width": {"value": 60.0, "unit": "mm"},
                        "thickness": {"value": 5.0, "unit": "mm"},
                    },
                }
            ],
        },
    }
    spine_path = project / "spine.yaml"
    spine_path.write_text(yaml.safe_dump(spine, sort_keys=False), encoding="utf-8")

    (project / "scripts" / "bracket.py").write_text(
        """from typing import Any
def build(parameters: dict[str, Any], design: Any) -> None:
    w = float(parameters["width"].to("mm").magnitude)
    t = float(parameters["thickness"].to("mm").magnitude)
    design.call("solid.box", length=w, width=w, height=t, body_name="bracket")
""",
        encoding="utf-8",
    )

    events: list[tuple[str, Any]] = []

    class _FakeDesign:
        def __enter__(self) -> "_FakeDesign":
            return self

        def __exit__(self, *args: Any) -> None:
            return None

        def call(self, command: str, **params: Any) -> dict[str, Any]:
            events.append(("call", command, params))
            if command in ("file.export", "file.export_step"):
                Path(params["path"]).write_text("ISO-10303-21;", encoding="utf-8")
            return {"ok": True}

        def tool(self, name: str, **params: Any) -> dict[str, Any]:
            events.append(("tool", name, params))
            if name == "export" and params.get("format") == "glb":
                Path(params["path"]).write_bytes(b"glTF")
            return {"ok": True}

    fake_sc = types.ModuleType("solidcraft")
    fake_sc.headless = lambda **kwargs: _FakeDesign()  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "solidcraft", fake_sc)

    with EngineeringService(project) as svc:
        res1 = svc.cad_build(
            param_overrides={"width": "75 mm", "thickness": 8.0},
            save_to_spine=False,
        )

    assert res1["saved_to_spine"] is False
    assert res1["glb_path"].endswith("artifacts/latest/demo_bracket.glb")
    assert res1["step_path"].endswith("artifacts/demo_bracket.step")
    assert Path(res1["glb_path"]).is_file()
    assert Path(res1["step_path"]).is_file()
    assert res1["parameters"]["width"] == {"value": 75.0, "unit": "mm"}
    assert res1["parameters"]["thickness"] == {"value": 8.0, "unit": "mm"}
    box_call = next(e for e in events if e[0] == "call" and e[1] == "solid.box")
    assert box_call[2]["length"] == 75.0
    assert box_call[2]["height"] == 8.0
    spine_after_1 = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
    assert spine_after_1["root"]["children"][0]["parameters"]["width"]["value"] == 60.0

    with EngineeringService(project) as svc:
        res2 = svc.cad_build(
            param_overrides={"width": "90 mm"},
            save_to_spine=True,
            export_glb=True,
            export_step=False,
        )
    assert res2["saved_to_spine"] is True
    assert res2["step_path"] is None
    spine_after_2 = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
    assert spine_after_2["root"]["children"][0]["parameters"]["width"] == {
        "value": 90.0,
        "unit": "mm",
    }


def test_fea_cli_cad_build_subcommand_and_mcp_registration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from eng_core import fea_cli
    from eng_mcp import server as mcp_server

    calls: list[dict[str, Any]] = []

    class _FakeService:
        def __init__(self, project_dir: Path) -> None:
            self.project_dir = project_dir

        def __enter__(self) -> "_FakeService":
            return self

        def __exit__(self, *args: Any) -> None:
            return None

        def cad_build(self, **kwargs: Any) -> dict[str, Any]:
            calls.append(kwargs)
            return {"glb_path": "a.glb", "step_path": "a.step", "parameters": {}, "saved_to_spine": kwargs["save_to_spine"]}

    monkeypatch.setattr(fea_cli, "EngineeringService", _FakeService)

    # CLI subcommand 'cad-build'
    rc = fea_cli.main([
        "cad-build",
        "--project",
        str(tmp_path),
        "--param",
        "width=75 mm",
        "--save-to-spine",
    ])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["saved_to_spine"] is True
    assert calls[0]["param_overrides"] == {"width": "75 mm"}

    # JSON request operation="cad-build"
    req_file = tmp_path / "cad-build.json"
    req_file.write_text(
        json.dumps({"operation": "cad-build", "project_path": str(tmp_path), "param_overrides": {"thickness": 6.0}}),
        encoding="utf-8",
    )
    rc2 = fea_cli.main(["--request", str(req_file)])
    assert rc2 == 0
    out2 = json.loads(capsys.readouterr().out)
    assert out2["saved_to_spine"] is False
    assert calls[1]["param_overrides"] == {"thickness": 6.0}

    # Verify eng_cad_build and upgraded FEA tools are registered on FastMCP
    tool_names = {t.name for t in asyncio.run(mcp_server.mcp.list_tools())}
    assert "eng_cad_build" in tool_names
    assert "eng_fea_preflight" in tool_names
    assert "eng_fea_run" in tool_names
    assert "eng_fea_sweep" in tool_names
