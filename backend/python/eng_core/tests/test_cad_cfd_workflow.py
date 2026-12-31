"""Focused CAD-to-CFD immutable mesh artifact handoff tests."""

from __future__ import annotations

import hashlib
import json
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

import pytest
import yaml
from eng_core.adapters.base import AdapterContext, AdapterError
from eng_core.adapters.cfd_adapter import CfdAdapter
from eng_core.adapters.openfoam_adapter import parse_openfoam_boundary_patches
from eng_core.adapters.runtime import (
    ExecutionOutcome,
    ExecutionRuntime,
    ExecutionSpec,
)
from eng_core.adapters.su2_adapter import parse_su2_mesh_markers
from eng_core.models import Spine

SU2_CFG = """SOLVER= EULER
MARKER_EULER= ( airfoil )
MARKER_FAR= ( farfield )
MARKER_MONITORING= ( airfoil )
MESH_FILENAME= meshes/input.su2
MESH_FORMAT= SU2
TABULAR_FORMAT= CSV
CONV_FILENAME= history
HISTORY_OUTPUT= (ITER, RMS_RES, LIFT, DRAG)
CONV_RESIDUAL_MINVAL= -12
ITER= 100
"""

SU2_MESH = """NPOIN= 4
0 0.0 0.0
1 1.0 0.0
2 1.0 1.0
3 0.0 1.0
NELEM= 1
9 0 1 2 3
NMARK= 2
MARKER_TAG= airfoil
MARKER_ELEMS= 2
MARKER_TAG= farfield
MARKER_ELEMS= 4
"""

SU2_HISTORY = """"Iteration","rms[Rho]","CD","CL"
0,-1.0,0.05,0.40
20,-12.1,0.026,0.52
"""

MSH_BYTES = b"""$MeshFormat
2.2 0 8
$EndMeshFormat
$PhysicalNames
4
2 1 "inlet"
2 2 "outlet"
2 3 "walls"
3 4 "fluid"
$EndPhysicalNames
$Nodes
4
1 0 0 0
2 1 0 0
3 1 1 0
4 0 0 1
$EndNodes
$Elements
4
1 2 2 1 1 1 2 3
2 2 2 2 2 1 3 4
3 2 2 3 3 2 3 4
4 4 2 4 4 1 2 3 4
$EndElements
"""

FOAM_BOUNDARY = """FoamFile
{
    class polyBoundaryMesh;
}
3
(
    inlet
    {
        type patch;
        nFaces 2;
        startFace 0;
    }
    outlet
    {
        type patch;
        nFaces 2;
        startFace 2;
    }
    walls
    {
        type wall;
        nFaces 4;
        startFace 4;
    }
)
"""

OnRun = Callable[[list[str], Path], subprocess.CompletedProcess[str]]


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _write_project(project: Path, adapter: str, config: dict[str, Any]) -> Spine:
    project.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema_version": 1,
        "project": {"name": "cad-cfd-handoff", "default_length_unit": "m"},
        "root": {"id": "root", "kind": "system"},
        "metadata": {adapter: config},
    }
    (project / "spine.yaml").write_text(
        yaml.safe_dump(payload, sort_keys=False), encoding="utf-8"
    )
    return Spine.model_validate(payload)


def _context(project: Path, spine: Spine) -> AdapterContext:
    run_dir = project / "runs" / "solver-run"
    run_dir.mkdir(parents=True, exist_ok=True)
    return AdapterContext(
        project_dir=project,
        run_dir=run_dir,
        spine=spine,
        parameters={"backend": "native"},
    )


def _record_artifact(
    project: Path,
    *,
    run_id: str = "mesh-run",
    run_adapter: str = "meshing",
    role: str,
    relative_path: str,
    data: bytes,
    length_unit: str | None = "m",
) -> Path:
    path = project / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    artifact = {
        "path": relative_path,
        "sha256": _sha256(path),
        "media_type": "text/plain",
        "role": role,
    }
    run_dir = project / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    manifest = {
        "run_id": run_id,
        "adapter": run_adapter,
        "status": "succeeded",
        "spine_sha256": _sha256(project / "spine.yaml"),
        "source_hashes": {},
        "inputs": [],
        "outputs": [artifact],
        "metadata": ({} if length_unit is None else {"length_unit": length_unit}),
    }
    (run_dir / "run.json").write_text(json.dumps(manifest), encoding="utf-8")
    return path


def _runtime(binaries: set[str], on_run: OnRun) -> ExecutionRuntime:
    def runner(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if len(cmd) == 2 and cmd[1] in ("-help", "--help", "--version"):
            return subprocess.CompletedProcess(
                cmd, 0, stdout="mock tool 1.0\n", stderr=""
            )
        cwd = Path(cast(str | Path, kwargs.get("cwd", ".")))
        return on_run(cmd, cwd)

    return ExecutionRuntime(
        which=lambda name: f"/mock/{name}" if name in binaries else None,
        import_checker=lambda _: (False, None),
        runner=runner,
    )


def _unexpected_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    raise AssertionError(f"Unexpected solver execution: {cmd} in {cwd}")


def _make_su2_project(
    tmp_path: Path,
    *,
    config_text: str = SU2_CFG,
    mesh_text: str = SU2_MESH,
    config_overrides: dict[str, Any] | None = None,
    reference: dict[str, Any] | None = None,
    run_adapter: str = "meshing",
    role: str = "mesh-su2",
) -> tuple[AdapterContext, Path]:
    project = tmp_path / "project"
    config: dict[str, Any] = {
        "config_file": "case/case.cfg",
        "mesh_artifact": reference or {"run_id": "mesh-run"},
    }
    config.update(config_overrides or {})
    spine = _write_project(project, "aerodynamics", config)
    config_path = project / "case" / "case.cfg"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(config_text, encoding="utf-8")
    artifact_path = _record_artifact(
        project,
        run_adapter=run_adapter,
        role=role,
        relative_path="artifacts/mesh-run/native.su2",
        data=mesh_text.encode("utf-8"),
    )
    return _context(project, spine), artifact_path


def _write_coefficients(case: Path) -> None:
    output = case / "postProcessing" / "forceCoeffs" / "0" / "coefficient.dat"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        "# Time Cd Cd(f) Cd(r) Cl Cl(f) Cl(r) CmPitch\n"
        "1 3.2e-1 1.2e-1 2e-1 8.5e-1 4e-1 4.5e-1 1e-2\n",
        encoding="utf-8",
    )


def _write_poly_mesh(
    case: Path, *, boundary: str = FOAM_BOUNDARY, complete: bool = True
) -> None:
    mesh = case / "constant" / "polyMesh"
    mesh.mkdir(parents=True, exist_ok=True)
    for name in ("points", "faces", "owner", "neighbour"):
        if complete or name != "neighbour":
            (mesh / name).write_text(f"mock {name}\n", encoding="utf-8")
    (mesh / "boundary").write_text(boundary, encoding="utf-8")


def _make_openfoam_project(
    tmp_path: Path,
    *,
    config_overrides: dict[str, Any] | None = None,
    reference: dict[str, Any] | None = None,
    run_adapter: str = "meshing",
    role: str = "mesh-msh",
    mesh_bytes: bytes = MSH_BYTES,
    length_unit: str | None = "m",
) -> tuple[AdapterContext, Path]:
    project = tmp_path / "project"
    config: dict[str, Any] = {
        "case_dir": "case",
        "mesh_artifact": reference or {"run_id": "mesh-run"},
        "mesh_converter": "gmshToFoam",
        "required_patches": ["inlet", "outlet", "walls"],
    }
    config.update(config_overrides or {})
    spine = _write_project(project, "cfd", config)
    case = project / "case"
    (case / "system").mkdir(parents=True, exist_ok=True)
    (case / "system" / "controlDict").write_text(
        "application simpleFoam;\nstartFrom startTime;\nstartTime 0;\n",
        encoding="utf-8",
    )
    # Its presence must never cause an artifact run to fall back to blockMesh.
    (case / "system" / "blockMeshDict").write_text(
        "mock blockMeshDict\n", encoding="utf-8"
    )
    artifact_path = _record_artifact(
        project,
        run_adapter=run_adapter,
        role=role,
        relative_path="artifacts/mesh-run/native.msh",
        data=mesh_bytes,
        length_unit=length_unit,
    )
    return _context(project, spine), artifact_path


def test_su2_artifact_is_staged_at_cfg_path_with_source_provenance(
    tmp_path: Path,
) -> None:
    context, artifact_path = _make_su2_project(tmp_path)
    calls: list[str] = []

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        calls.append(Path(cmd[0]).name)
        assert cmd[1:] == ["case.cfg"]
        assert (cwd / "meshes" / "input.su2").read_text(encoding="utf-8") == SU2_MESH
        assert not (context.project_dir / "case" / "meshes" / "input.su2").exists()
        (cwd / "history.csv").write_text(SU2_HISTORY, encoding="utf-8")
        return subprocess.CompletedProcess(
            cmd, 0, stdout="All convergence criteria satisfied\n", stderr=""
        )

    result = CfdAdapter(
        name="aerodynamics",
        implementation_name="su2",
        runtime=_runtime({"SU2_CFD"}, on_run),
    ).run(context)

    assert calls == ["SU2_CFD"]
    assert result.metadata["mesh_source_run_id"] == "mesh-run"
    assert result.metadata["mesh_source_adapter"] == "meshing"
    assert result.metadata["mesh_artifact"]["path"] == ("artifacts/mesh-run/native.su2")
    assert result.metadata["mesh_markers"] == {"airfoil": 2, "farfield": 4}
    original = next(item for item in result.inputs if item.role == "mesh-su2")
    assert original.path == "artifacts/mesh-run/native.su2"
    assert original.sha256 == _sha256(artifact_path)
    report = json.loads(
        (context.run_dir / "su2-report.json").read_text(encoding="utf-8")
    )
    assert report["mesh_source_run_id"] == "mesh-run"
    assert report["mesh_staged_path"] == "case/meshes/input.su2"


@pytest.mark.parametrize(
    ("mesh_text", "message"),
    [
        (
            SU2_MESH.replace("MARKER_TAG= farfield\nMARKER_ELEMS= 4\n", "").replace(
                "NMARK= 2", "NMARK= 1"
            ),
            "missing markers: farfield",
        ),
        (
            SU2_MESH.replace("MARKER_ELEMS= 4", "MARKER_ELEMS= 0"),
            "zero MARKER_ELEMS: farfield",
        ),
        (
            SU2_MESH.replace("MARKER_TAG= airfoil", "MARKER_TAG= wing"),
            "missing markers: airfoil",
        ),
        ("opaque artifact, not SU2 mesh text", "missing markers: airfoil, farfield"),
    ],
)
def test_su2_artifact_rejects_missing_wrong_and_empty_markers(
    tmp_path: Path, mesh_text: str, message: str
) -> None:
    context, _ = _make_su2_project(tmp_path, mesh_text=mesh_text)

    def unexpected_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        raise AssertionError("SU2_CFD must not execute with invalid markers")

    with pytest.raises(AdapterError, match=message):
        CfdAdapter(
            name="aerodynamics",
            implementation_name="su2",
            runtime=_runtime({"SU2_CFD"}, unexpected_run),
        ).run(context)


def test_su2_mesh_parser_rejects_incomplete_marker_pair() -> None:
    assert parse_su2_mesh_markers(SU2_MESH) == {"airfoil": 2, "farfield": 4}
    with pytest.raises(AdapterError, match="no MARKER_ELEMS"):
        parse_su2_mesh_markers("NMARK= 1\nMARKER_TAG= airfoil\n")


def test_su2_artifact_rejects_null_reference(tmp_path: Path) -> None:
    context, _ = _make_su2_project(tmp_path, config_overrides={"mesh_artifact": None})
    with pytest.raises(AdapterError, match="Artifact reference must be an object"):
        CfdAdapter(
            name="aerodynamics",
            implementation_name="su2",
            runtime=_runtime(set(), _unexpected_run),
        ).run(context)


def test_su2_artifact_rejects_wrong_source_adapter(tmp_path: Path) -> None:
    context, _ = _make_su2_project(tmp_path, run_adapter="other")
    with pytest.raises(AdapterError, match="not 'meshing'"):
        CfdAdapter(
            name="aerodynamics",
            implementation_name="su2",
            runtime=_runtime(set(), _unexpected_run),
        ).run(context)


def test_su2_artifact_rejects_tampered_bytes(tmp_path: Path) -> None:
    context, artifact_path = _make_su2_project(tmp_path)
    artifact_path.write_text(SU2_MESH + "% tampered\n", encoding="utf-8")
    with pytest.raises(AdapterError, match="artifact changed"):
        CfdAdapter(
            name="aerodynamics",
            implementation_name="su2",
            runtime=_runtime(set(), _unexpected_run),
        ).run(context)


def test_su2_artifact_rejects_escaping_cfg_mesh_filename(tmp_path: Path) -> None:
    context, _ = _make_su2_project(
        tmp_path,
        config_text=SU2_CFG.replace(
            "MESH_FILENAME= meshes/input.su2", "MESH_FILENAME= ../outside.su2"
        ),
    )
    with pytest.raises(AdapterError, match="case-relative"):
        CfdAdapter(
            name="aerodynamics",
            implementation_name="su2",
            runtime=_runtime(set(), _unexpected_run),
        ).run(context)


def test_openfoam_artifact_converts_before_solver_and_never_uses_blockmesh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    context, artifact_path = _make_openfoam_project(tmp_path)
    calls: list[str] = []
    docker_converter_commands: list[list[str]] = []

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        binary = Path(cmd[0]).name
        calls.append(binary)
        if binary == "gmshToFoam":
            assert cmd[1:] == ["engbench-gmsh.msh"]
            assert (cwd / "engbench-gmsh.msh").read_bytes() == MSH_BYTES
            _write_poly_mesh(cwd)
            return subprocess.CompletedProcess(cmd, 0, stdout="converted\n", stderr="")
        assert binary == "simpleFoam"
        assert (cwd / "constant" / "polyMesh" / "neighbour").is_file()
        _write_coefficients(cwd)
        return subprocess.CompletedProcess(
            cmd,
            0,
            stdout="Solving for p, Initial residual = 1e-6\n",
            stderr="",
        )

    runtime = _runtime({"gmshToFoam", "simpleFoam", "blockMesh"}, on_run)
    original_execute = runtime.execute

    def recording_execute(
        spec: ExecutionSpec, args: list[str], **kwargs: Any
    ) -> ExecutionOutcome:
        if spec.adapter == "openfoam-gmshToFoam":
            command = kwargs.get("docker_command")
            assert isinstance(command, list)
            docker_converter_commands.append(command)
        return original_execute(spec, args, **kwargs)

    monkeypatch.setattr(runtime, "execute", recording_execute)
    result = CfdAdapter(runtime=runtime).run(context)

    assert calls == ["gmshToFoam", "simpleFoam"]
    assert docker_converter_commands == [
        ["gmshToFoam", "/work/engbench-gmsh.msh", "-case", "/work"]
    ]
    assert result.metadata["blockMesh_command"] == []
    assert Path(result.metadata["gmshToFoam_command"][0]).name == "gmshToFoam"
    assert result.metadata["mesh_converter"] == "gmshToFoam"
    assert result.metadata["mesh_source_run_id"] == "mesh-run"
    assert result.metadata["mesh_source_adapter"] == "meshing"
    assert result.metadata["converted_patches"] == ["inlet", "outlet", "walls"]
    original = next(item for item in result.inputs if item.role == "mesh-msh")
    assert original.path == "artifacts/mesh-run/native.msh"
    assert original.sha256 == _sha256(artifact_path)
    assert result.metadata["gmshToFoam_input_hash"] != result.metadata["input_hash"]
    report = json.loads(
        (context.run_dir / "openfoam-report.json").read_text(encoding="utf-8")
    )
    assert report["commands"]["blockMesh"] == []
    assert report["commands"]["gmshToFoam"]
    assert report["mesh_artifact"]["run_adapter"] == "meshing"
    assert {item.role for item in result.artifacts}.issuperset(
        {"openfoam-gmshToFoam-log", "openfoam-solver-log"}
    )


def test_openfoam_artifact_scales_declared_mesh_units_to_metres(
    tmp_path: Path,
) -> None:
    context, _ = _make_openfoam_project(tmp_path, length_unit="mm")

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        binary = Path(cmd[0]).name
        if binary == "gmshToFoam":
            staged = (cwd / "engbench-gmsh.msh").read_text(encoding="utf-8")
            assert "2 0.001 0 0" in staged
            assert "3 0.001 0.001 0" in staged
            assert "4 0 0 0.001" in staged
            _write_poly_mesh(cwd)
            return subprocess.CompletedProcess(cmd, 0, stdout="converted\n", stderr="")
        assert binary == "simpleFoam"
        _write_coefficients(cwd)
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Solving for p, Initial residual = 1e-6\n", stderr=""
        )

    result = CfdAdapter(runtime=_runtime({"gmshToFoam", "simpleFoam"}, on_run)).run(
        context
    )
    assert result.metadata["mesh_length_unit"] == "mm"
    assert result.metadata["mesh_scale_to_m"] == 0.001


def test_openfoam_artifact_requires_declared_mesh_units(tmp_path: Path) -> None:
    context, _ = _make_openfoam_project(tmp_path, length_unit=None)
    with pytest.raises(AdapterError, match="does not declare length_unit"):
        CfdAdapter(runtime=_runtime(set(), _unexpected_run)).run(context)


def test_openfoam_artifact_rejects_untagged_msh_physical_groups(
    tmp_path: Path,
) -> None:
    untagged = MSH_BYTES
    for tag in (1, 2, 3, 4):
        untagged = untagged.replace(
            f" 2 {tag} {tag} ".encode(), f" 2 0 {tag} ".encode()
        )
    assert untagged != MSH_BYTES
    context, _ = _make_openfoam_project(tmp_path, mesh_bytes=untagged)

    with pytest.raises(
        AdapterError,
        match="required patches have no tagged elements: inlet, outlet, walls",
    ):
        CfdAdapter(runtime=_runtime({"gmshToFoam", "simpleFoam"}, _unexpected_run)).run(
            context
        )


def test_openfoam_converter_failure_stops_before_solver(tmp_path: Path) -> None:
    context, _ = _make_openfoam_project(tmp_path)
    calls: list[str] = []

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        calls.append(Path(cmd[0]).name)
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="bad MSH")

    with pytest.raises(AdapterError, match=r"gmshToFoam failed.*bad MSH"):
        CfdAdapter(runtime=_runtime({"gmshToFoam", "simpleFoam"}, on_run)).run(context)
    assert calls == ["gmshToFoam"]


def test_openfoam_converted_mesh_requires_complete_polymesh(tmp_path: Path) -> None:
    context, _ = _make_openfoam_project(tmp_path)
    calls: list[str] = []

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        calls.append(Path(cmd[0]).name)
        _write_poly_mesh(cwd, complete=False)
        return subprocess.CompletedProcess(cmd, 0, stdout="converted", stderr="")

    with pytest.raises(AdapterError, match="complete constant/polyMesh"):
        CfdAdapter(runtime=_runtime({"gmshToFoam", "simpleFoam"}, on_run)).run(context)
    assert calls == ["gmshToFoam"]


def test_openfoam_converted_mesh_requires_all_declared_patches(
    tmp_path: Path,
) -> None:
    context, _ = _make_openfoam_project(tmp_path)
    calls: list[str] = []
    boundary = FOAM_BOUNDARY.replace("outlet", "other")

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        calls.append(Path(cmd[0]).name)
        _write_poly_mesh(cwd, boundary=boundary)
        return subprocess.CompletedProcess(cmd, 0, stdout="converted", stderr="")

    with pytest.raises(AdapterError, match="required patches: outlet"):
        CfdAdapter(runtime=_runtime({"gmshToFoam", "simpleFoam"}, on_run)).run(context)
    assert calls == ["gmshToFoam"]
    assert parse_openfoam_boundary_patches(boundary) == {"inlet", "other", "walls"}


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"mesh_converter": "blockMesh"}, "mesh_converter"),
        ({"mesh_converter": None}, "mesh_converter"),
        ({"required_patches": []}, "required_patches"),
    ],
)
def test_openfoam_artifact_requires_explicit_converter_and_patches(
    tmp_path: Path, overrides: dict[str, Any], message: str
) -> None:
    context, _ = _make_openfoam_project(tmp_path, config_overrides=overrides)
    with pytest.raises(AdapterError, match=message):
        CfdAdapter(runtime=_runtime(set(), _unexpected_run)).run(context)


def test_openfoam_artifact_rejects_wrong_role_and_tampering(tmp_path: Path) -> None:
    wrong_role, _ = _make_openfoam_project(tmp_path / "role", role="mesh-su2")
    with pytest.raises(AdapterError, match="Expected exactly one output"):
        CfdAdapter(runtime=_runtime(set(), _unexpected_run)).run(wrong_role)

    tampered, artifact_path = _make_openfoam_project(tmp_path / "tampered")
    artifact_path.write_bytes(MSH_BYTES + b"tampered\n")
    with pytest.raises(AdapterError, match="artifact changed"):
        CfdAdapter(runtime=_runtime(set(), _unexpected_run)).run(tampered)
