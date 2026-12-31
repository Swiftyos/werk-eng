"""Focused CAD -> Gmsh -> CalculiX workflow tests."""

from __future__ import annotations

import importlib.util
import json
import math
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

import pytest
import yaml
from eng_core.adapters.base import AdapterContext, AdapterError
from eng_core.adapters.calculix_adapter import (
    StructuralAnalysisAdapter,
    generate_calculix_inp,
)
from eng_core.adapters.calculix_mesh import (
    build_static_case,
    parse_gmsh_msh2_ascii,
    render_calculix_include,
    static_case_lines,
)
from eng_core.adapters.gmsh_adapter import MeshingAdapter
from eng_core.adapters.runtime import ExecutionRuntime, make_artifact
from eng_core.adapters.solidcraft_adapter import SolidCraftBuildAdapter
from eng_core.adapters.su2_adapter import parse_su2_mesh_markers
from eng_core.models import Artifact, Spine
from eng_core.service import EngineeringService


def _sha256(path: Path) -> str:
    import hashlib

    return hashlib.sha256(path.read_bytes()).hexdigest()


def _project(tmp_path: Path, metadata: dict[str, Any] | None = None) -> Path:
    project = tmp_path / "proj"
    project.mkdir(parents=True, exist_ok=True)
    spine = {
        "schema_version": 1,
        "project": {"name": "cad-fea-test", "default_length_unit": "mm"},
        "root": {"id": "root", "kind": "system"},
        "metadata": metadata or {},
    }
    (project / "spine.yaml").write_text(
        yaml.safe_dump(spine, sort_keys=False), encoding="utf-8"
    )
    return project


def _context(
    project: Path,
    parameters: dict[str, Any] | None = None,
    run_id: str = "context-run",
) -> AdapterContext:
    run_dir = project / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    spine = Spine.model_validate(
        yaml.safe_load((project / "spine.yaml").read_text(encoding="utf-8"))
    )
    return AdapterContext(
        project_dir=project,
        run_dir=run_dir,
        spine=spine,
        parameters=parameters if parameters is not None else {},
    )


def _record_run(
    project: Path,
    run_id: str,
    adapter: str,
    outputs: list[Artifact],
    inputs: list[Artifact] | None = None,
) -> None:
    run_dir = project / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    manifest = {
        "schema_version": 1,
        "run_id": run_id,
        "run_type": "build" if adapter == "cad_build" else "solver",
        "adapter": adapter,
        "adapter_version": "test",
        "status": "succeeded",
        "verification_status": "unverified",
        "project": "cad-fea-test",
        "spine_sha256": _sha256(project / "spine.yaml"),
        "source_hashes": {},
        "inputs": [artifact.model_dump(mode="json") for artifact in (inputs or [])],
        "outputs": [artifact.model_dump(mode="json") for artifact in outputs],
        "metadata": {},
    }
    (run_dir / "run.json").write_text(json.dumps(manifest), encoding="utf-8")


def _sample_msh(element_type: int = 4) -> str:
    if element_type == 4:
        nodes = """4
1 0 0 0
2 0 1 0
3 0 0 1
4 1 0 0"""
        element = "1 4 2 0 1 1 2 3 4"
    elif element_type == 11:
        nodes = """10
1 0 0 0
2 0 1 0
3 0 0 1
4 1 0 0
5 0 0.5 0
6 0 0.5 0.5
7 0 0 0.5
8 0.5 0 0
9 0.5 0 0.5
10 0.5 0.5 0"""
        element = "1 11 2 0 1 1 2 3 4 5 6 7 8 9 10"
    else:
        raise ValueError("unsupported test element")
    return f"""$MeshFormat
2.2 0 8
$EndMeshFormat
$Nodes
{nodes}
$EndNodes
$Elements
1
{element}
$EndElements
"""


def _static_case() -> dict[str, Any]:
    return {
        "node_sets": {
            "FIXED": {
                "axis": "x",
                "at": {"value": 0, "unit": "mm"},
                "tolerance": {"value": 1e-7, "unit": "mm"},
            },
            "LOADED": {
                "axis": "x",
                "at": {"value": 1, "unit": "mm"},
                "tolerance": {"value": 1e-7, "unit": "mm"},
            },
        },
        "constraints": [{"node_set": "FIXED", "dofs": [1, 2, 3]}],
        "loads": [
            {
                "node_set": "LOADED",
                "dof": 1,
                "total_force": {"value": 12, "unit": "N"},
            }
        ],
    }


def _structural_metadata() -> dict[str, Any]:
    return {
        "structural_analysis": {
            "analysis_type": "static",
            "youngs_modulus": {"value": 210, "unit": "GPa"},
            "poissons_ratio": 0.3,
            "static_case": _static_case(),
        }
    }


def _mock_runtime(
    binaries: dict[str, str],
    on_run: Callable[[list[str], Path], subprocess.CompletedProcess[str]],
) -> ExecutionRuntime:
    def which(name: str) -> str | None:
        return binaries.get(name)

    def import_checker(package: str) -> tuple[bool, str | None]:
        return False, None

    def runner(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if len(cmd) == 2 and cmd[1] in {"-v", "-version", "--version"}:
            return subprocess.CompletedProcess(cmd, 0, stdout="tool 1.0\n", stderr="")
        return on_run(cmd, Path(kwargs.get("cwd", ".")))

    return ExecutionRuntime(which=which, import_checker=import_checker, runner=runner)


def _unavailable_runtime() -> ExecutionRuntime:
    return ExecutionRuntime(
        which=lambda _: None, import_checker=lambda _: (False, None)
    )


def test_msh2_static_case_include_and_actual_load_division() -> None:
    mesh = parse_gmsh_msh2_ascii(_sample_msh())
    case = build_static_case(mesh, _static_case(), {"EXTRA": (4,)})
    assert case.node_sets["FIXED"] == (1, 2, 3)
    assert case.node_sets["LOADED"] == (4,)
    assert case.loads[0].per_node_force_n == 12.0

    include = render_calculix_include(mesh, case.node_sets)
    assert "*NODE, NSET=NALL" in include
    assert "*ELEMENT, TYPE=C3D4, ELSET=EALL" in include
    assert "*NSET, NSET=FIXED" in include
    assert "*NSET, NSET=EXTRA" in include
    load_lines = static_case_lines(case)
    assert "4, 1, 12" in load_lines
    assert sum(float(line.split(",")[2]) for line in load_lines[5:]) == 12.0

    deck = generate_calculix_inp(
        analysis_type="static",
        youngs_modulus_mpa=210000.0,
        poissons_ratio=0.3,
        density_tonne_mm3=7.85e-9,
        thermal_conductivity_w_mm_k=0.05,
        load_force_n=999.0,
        ambient_temp_k=293.15,
        heat_flux_w_mm2=0.0,
        num_modes=1,
        mesh_include="mesh.inc",
        static_case=case,
    )
    assert "*INCLUDE, INPUT=mesh.inc" in deck
    assert "4, 1, 12" in deck
    assert "LOADED, 3" not in deck

    mesh10 = parse_gmsh_msh2_ascii(_sample_msh(11))
    include10 = render_calculix_include(mesh10, {})
    assert "*ELEMENT, TYPE=C3D10, ELSET=EALL" in include10
    assert "1, 1, 2, 3, 4, 5, 6, 7, 8, 10, 9" in include10


def test_msh2_rejects_unsupported_elements_and_empty_selectors() -> None:
    unsupported = _sample_msh().replace("1 4 2 0 1 1 2 3 4", "1 5 2 0 1 1 2 3 4")
    with pytest.raises(AdapterError, match="Unsupported Gmsh element type"):
        parse_gmsh_msh2_ascii(unsupported)

    mesh = parse_gmsh_msh2_ascii(_sample_msh())
    case = _static_case()
    case["node_sets"]["LOADED"]["at"] = {"value": 99, "unit": "mm"}
    with pytest.raises(AdapterError, match="selected no nodes"):
        build_static_case(mesh, case, {})
    with pytest.raises(AdapterError, match="MSH2 ASCII"):
        parse_gmsh_msh2_ascii(_sample_msh().replace("2.2 0 8", "4.1 0 8"))


def test_gmsh_immutable_build_explicit_reference_su2_and_no_latest(
    tmp_path: Path,
) -> None:
    project = _project(
        tmp_path,
        {
            "meshing": {
                "output_formats": ["msh", "su2"],
                "physical_groups": {"SOLID": {"dimension": 3, "entities": [1]}},
            }
        },
    )
    immutable = project / "artifacts" / "build-run" / "solid.step"
    immutable.parent.mkdir(parents=True)
    immutable.write_bytes(b"immutable-step")
    latest = project / "artifacts" / "latest" / "assembly.step"
    latest.parent.mkdir(parents=True)
    latest.write_bytes(b"mutable-latest")
    build_artifact = make_artifact(immutable, project, "step-ap242", "application/step")
    _record_run(project, "build-run", "cad_build", [build_artifact])

    def on_gmsh(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        assert (cwd / "input.step").read_bytes() == b"immutable-step"
        assert 'Physical Volume("SOLID") = {1};' in (cwd / "mesh.geo").read_text()
        if cmd[cmd.index("-format") + 1] == "su2":
            (cwd / "mesh.su2").write_text("native-su2\n", encoding="utf-8")
        else:
            (cwd / "mesh.msh").write_text(_sample_msh(), encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="Done\n", stderr="")

    runtime = _mock_runtime({"gmsh": "/usr/bin/gmsh"}, on_gmsh)
    result = MeshingAdapter(runtime).run(
        _context(project, {"build_run_id": "build-run"}, "mesh-context")
    )
    assert result.inputs[0] == build_artifact
    assert result.metadata["source_runs"][0]["run_id"] == "build-run"
    assert any(artifact.role == "mesh-su2" for artifact in result.artifacts)

    explicit = MeshingAdapter(runtime).run(
        _context(
            project,
            {"input_artifact": {"run_id": "build-run"}},
            "explicit-context",
        )
    )
    assert explicit.inputs[0].sha256 == build_artifact.sha256

    with pytest.raises(AdapterError, match="never used"):
        MeshingAdapter(runtime).run(_context(project, run_id="no-input-context"))
    with pytest.raises(AdapterError, match="non-empty list"):
        MeshingAdapter(_unavailable_runtime())._physical_groups(
            {"physical_groups": {"BAD": {"dimension": 2, "entities": []}}}, 3
        )


def test_gmsh_requested_meshio_conversion_fails_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _project(
        tmp_path,
        {"meshing": {"input_file": "part.step", "output_formats": ["msh", "inp"]}},
    )
    (project / "part.step").write_text("step\n", encoding="utf-8")

    def on_gmsh(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "mesh.msh").write_text(_sample_msh(), encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="Done\n", stderr="")

    monkeypatch.setitem(sys.modules, "meshio", None)
    with pytest.raises(AdapterError, match="require optional meshio"):
        MeshingAdapter(_mock_runtime({"gmsh": "/usr/bin/gmsh"}, on_gmsh)).run(
            _context(project)
        )


def test_meshio_abaqus_filters_vertex_and_conversion_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = ModuleType("meshio")
    cells = [SimpleNamespace(type="vertex"), SimpleNamespace(type="tetra")]

    def fake_read(path: Any) -> Any:
        return SimpleNamespace(points=[[0, 0, 0]], cells=cells)

    def fake_mesh(points: Any, cells: list[Any]) -> Any:
        return SimpleNamespace(points=points, cells=cells)

    def fake_write(target: Any, mesh: Any, file_format: str | None = None) -> None:
        assert file_format == "abaqus"
        assert [cell.type for cell in mesh.cells] == ["tetra"]
        Path(target).write_text("abaqus\n", encoding="utf-8")

    fake.__dict__.update(read=fake_read, Mesh=fake_mesh, write=fake_write)
    monkeypatch.setitem(sys.modules, "meshio", fake)
    adapter = MeshingAdapter(_unavailable_runtime())
    exported = adapter._convert_with_meshio(Path("mesh.msh"), ["inp"], tmp_path)
    assert exported[0].read_text(encoding="utf-8") == "abaqus\n"

    def fail_write(target: Any, mesh: Any, file_format: str | None = None) -> None:
        raise OSError("disk full")

    fake.__dict__["write"] = fail_write
    with pytest.raises(AdapterError, match="conversion failed"):
        adapter._convert_with_meshio(Path("mesh.msh"), ["vtk"], tmp_path)


def test_calculix_mesh_artifact_lineage_load_and_tamper_stale_checks(
    tmp_path: Path,
) -> None:
    project = _project(tmp_path, _structural_metadata())
    mesh_path = project / "artifacts" / "mesh-run" / "mesh.msh"
    mesh_path.parent.mkdir(parents=True)
    original = _sample_msh()
    mesh_path.write_text(original, encoding="utf-8")
    mesh_artifact = make_artifact(mesh_path, project, "mesh-msh", "text/plain")
    _record_run(project, "mesh-run", "meshing", [mesh_artifact])
    reference = {"run_id": "mesh-run", "sha256": mesh_artifact.sha256}

    def on_ccx(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        deck = (cwd / "case.inp").read_text(encoding="utf-8")
        assert "*INCLUDE, INPUT=mesh.inc" in deck
        assert "4, 1, 12" in deck
        (cwd / "case.dat").write_text(
            """ displacements (vx,vy,vz) for set NALL and time 1.0
1 0.0 0.0 0.0
4 0.25 0.0 0.0
""",
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(cmd, 0, stdout="Job finished\n", stderr="")

    result = StructuralAnalysisAdapter(
        _mock_runtime({"ccx": "/usr/bin/ccx"}, on_ccx)
    ).run(_context(project, {"mesh_artifact": reference}))
    assert result.inputs[0] == mesh_artifact
    assert result.metadata["source_runs"][0]["run_id"] == "mesh-run"
    load = result.metadata["static_case"]["loads"][0]
    assert load["selected_node_count"] == 1
    assert load["applied_force_total_n"] == 12.0
    assert result.metrics["max_displacement"].value == 0.25

    mesh_path.write_text(original + "tampered\n", encoding="utf-8")
    with pytest.raises(AdapterError, match="changed"):
        StructuralAnalysisAdapter(_unavailable_runtime()).run(
            _context(project, {"mesh_artifact": reference}, "tampered-context")
        )

    mesh_path.write_text(original, encoding="utf-8")
    spine_path = project / "spine.yaml"
    spine = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
    spine["project"]["name"] = "changed-spine"
    spine_path.write_text(yaml.safe_dump(spine), encoding="utf-8")
    with pytest.raises(AdapterError, match="stale"):
        StructuralAnalysisAdapter(_unavailable_runtime()).run(
            _context(project, {"mesh_artifact": reference}, "stale-context")
        )


def test_calculix_mesh_artifact_requires_explicit_physics(tmp_path: Path) -> None:
    project = _project(
        tmp_path,
        {"structural_analysis": {"static_case": _static_case()}},
    )
    with pytest.raises(AdapterError, match="explicit physics"):
        StructuralAnalysisAdapter(_unavailable_runtime()).run(
            _context(project, {"mesh_artifact": {"run_id": "missing"}})
        )


def _solidcraft_cli_available() -> bool:
    if importlib.util.find_spec("solidcraft") is None:
        return False
    try:
        from solidcraft import find_cli

        return Path(find_cli()).is_file()
    except (ImportError, OSError, RuntimeError):
        return False


@pytest.mark.slow
@pytest.mark.parametrize("element_order", [1, 2])
@pytest.mark.skipif(
    shutil.which("gmsh") is None
    or shutil.which("ccx") is None
    or not _solidcraft_cli_available(),
    reason="real SolidCraft, Gmsh, and CalculiX executables are required",
)
def test_real_single_solid_static_workflow_smoke(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, element_order: int
) -> None:
    """Exercise execution and lineage only; this is not physics validation."""

    monkeypatch.setitem(sys.modules, "meshio", None)
    project = tmp_path / "single-solid"
    scripts = project / "scripts"
    scripts.mkdir(parents=True)
    (scripts / "build.py").write_text(
        '''"""Disposable single-solid SolidCraft project."""
from typing import Any, Protocol
from pint import Quantity

class Design(Protocol):
    def call(self, command: str, **params: Any) -> dict[str, Any]: ...

def build(parameters: dict[str, Quantity], design: Design) -> None:
    design.call(
        "solid.box",
        length=parameters["length"].to("mm").magnitude,
        width=parameters["width"].to("mm").magnitude,
        height=parameters["height"].to("mm").magnitude,
        corner=[0, 0, 0],
        body_name="single_solid",
    )
''',
        encoding="utf-8",
    )
    static_case = _static_case()
    static_case["node_sets"]["LOADED"]["at"] = {"value": 20, "unit": "mm"}
    static_case["loads"][0]["total_force"] = {"value": 100, "unit": "N"}
    spine = {
        "schema_version": 1,
        "project": {"name": "single-solid", "default_length_unit": "mm"},
        "root": {
            "id": "solid",
            "kind": "part",
            "source": {
                "script": "scripts/build.py",
                "entrypoint": "build",
                "length_unit": "mm",
                "timeout_seconds": 120,
            },
            "parameters": {
                "length": {"value": 20, "unit": "mm"},
                "width": {"value": 10, "unit": "mm"},
                "height": {"value": 5, "unit": "mm"},
            },
        },
        "metadata": {
            "meshing": {
                "mesh_size": {"value": 4, "unit": "mm"},
                "min_mesh_size": {"value": 1, "unit": "mm"},
                "max_mesh_size": {"value": 4, "unit": "mm"},
                "element_order": element_order,
                "output_formats": ["msh", "su2"],
                "physical_groups": {
                    "SOLID": {"dimension": 3, "entities": [1]},
                    "WALL": {"dimension": 2, "entities": [1]},
                },
                "timeout_seconds": 180,
            },
            "structural_analysis": {
                "analysis_type": "static",
                "youngs_modulus": {"value": 210, "unit": "GPa"},
                "poissons_ratio": 0.3,
                "static_case": static_case,
                "timeout_seconds": 300,
            },
        },
    }
    (project / "spine.yaml").write_text(
        yaml.safe_dump(spine, sort_keys=False), encoding="utf-8"
    )

    service = EngineeringService(project)
    assert isinstance(service.cad_build, SolidCraftBuildAdapter)
    build = service.build()
    assert build["status"] == "succeeded"
    build_step = next(
        artifact for artifact in build["artifacts"] if artifact["role"] == "step-ap242"
    )
    build_id = build["run_id"]

    mesh = service.run("meshing", parameters={"build_run_id": build_id})
    assert mesh["status"] == "succeeded"
    assert set(mesh["metadata"]["physical_groups"]) == {"SOLID", "WALL"}
    mesh_output = next(
        artifact for artifact in mesh["artifacts"] if artifact["role"] == "mesh-msh"
    )
    mesh_id = mesh["run_id"]
    su2_output = next(
        artifact for artifact in mesh["artifacts"] if artifact["role"] == "mesh-su2"
    )
    su2_path = project / su2_output["path"]
    assert su2_path.stat().st_size > 0
    assert _sha256(su2_path) == su2_output["sha256"]
    assert (
        parse_su2_mesh_markers(su2_path.read_text(encoding="utf-8")).get("WALL", 0) > 0
    )
    parsed_msh = parse_gmsh_msh2_ascii(
        (project / mesh_output["path"]).read_text(encoding="utf-8")
    )
    tagged_elements = [
        element
        for element in parsed_msh.elements
        if element.element_type in {2, 4, 9, 11}
    ]
    assert tagged_elements
    assert all(element.tags and element.tags[0] > 0 for element in tagged_elements)

    fea = service.run(
        "structural_analysis",
        parameters={
            "mesh_artifact": {
                "run_id": mesh_id,
                "sha256": mesh_output["sha256"],
            }
        },
    )
    assert fea["status"] == "succeeded"
    fea_id = fea["run_id"]
    displacement = fea["metrics"]["max_displacement"]["value"]
    assert math.isfinite(displacement) and displacement > 0

    for artifact in (build_step, mesh_output):
        path = project / artifact["path"]
        assert path.is_file()
        assert _sha256(path) == artifact["sha256"]
    build_manifest = json.loads(
        (project / "runs" / build_id / "run.json").read_text(encoding="utf-8")
    )
    mesh_manifest = json.loads(
        (project / "runs" / mesh_id / "run.json").read_text(encoding="utf-8")
    )
    fea_manifest = json.loads(
        (project / "runs" / fea_id / "run.json").read_text(encoding="utf-8")
    )
    assert build_manifest["metadata"]["cad_implementation"] == "solidcraft"
    assert mesh_manifest["metadata"]["source_runs"][0]["run_id"] == build_id
    assert fea_manifest["metadata"]["source_runs"][0]["run_id"] == mesh_id
    assert any(
        artifact["path"] == build_step["path"]
        and artifact["sha256"] == build_step["sha256"]
        for artifact in mesh_manifest["inputs"]
    )
    assert any(
        artifact["path"] == mesh_output["path"]
        and artifact["sha256"] == mesh_output["sha256"]
        for artifact in fea_manifest["inputs"]
    )
    assert (
        len(
            {
                build_manifest["spine_sha256"],
                mesh_manifest["spine_sha256"],
                fea_manifest["spine_sha256"],
                _sha256(project / "spine.yaml"),
            }
        )
        == 1
    )

    load = fea["metadata"]["static_case"]["loads"][0]
    assert load["selected_node_count"] > 0
    assert load["per_node_force_n"] == pytest.approx(
        load["total_force_n"] / load["selected_node_count"]
    )
    assert load["applied_force_total_n"] == pytest.approx(100.0)
    deck_lines = (
        (project / "runs" / fea_id / "stage" / "case.inp")
        .read_text(encoding="utf-8")
        .splitlines()
    )
    load_start = deck_lines.index("*CLOAD") + 1
    cload_values: list[float] = []
    for line in deck_lines[load_start:]:
        if line.startswith("*"):
            break
        cload_values.append(float(line.split(",")[2]))
    assert len(cload_values) == load["selected_node_count"]
    assert sum(cload_values) == pytest.approx(100.0)
    assert all(
        value == pytest.approx(load["per_node_force_n"]) for value in cload_values
    )

    output_roles = {artifact["role"] for artifact in fea["artifacts"]}
    assert "calculix-dat" in output_roles
    assert "calculix-frd" in output_roles
    for artifact in fea["artifacts"]:
        if artifact["role"] in {"calculix-dat", "calculix-frd"}:
            output = project / artifact["path"]
            assert output.stat().st_size > 0
            assert _sha256(output) == artifact["sha256"]
    dat_text = next(
        (project / artifact["path"]).read_text(encoding="utf-8")
        for artifact in fea["artifacts"]
        if artifact["role"] == "calculix-dat"
    )
    assert "displacements" in dat_text.lower()
