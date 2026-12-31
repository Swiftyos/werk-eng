"""Offline and real known-answer validation for the OpenFOAM CFD adapter."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

import pytest
import yaml
from eng_core.adapters.base import AdapterContext, AdapterError, AdapterRegistry
from eng_core.adapters.cfd_adapter import CfdAdapter
from eng_core.adapters.openfoam_adapter import (
    OPENFOAM_DOCKER_IMAGE,
    parse_openfoam_force_coeffs,
    parse_openfoam_log,
    parse_openfoam_surface_field_value,
    stage_openfoam_case,
)
from eng_core.adapters.runtime import ExecutionRuntime
from eng_core.adapters.rust_adapter import RustAdapterRouter
from eng_core.models import Spine
from eng_core.service import EngineeringService

OnRun = Callable[[list[str], Path], subprocess.CompletedProcess[str]]


def _spine(cfd: dict[str, Any] | None = None) -> Spine:
    return Spine.model_validate(
        {
            "schema_version": 1,
            "project": {"name": "openfoam-test", "default_length_unit": "m"},
            "root": {"id": "root", "kind": "system"},
            "metadata": {"cfd": cfd or {}},
        }
    )


def _context(
    tmp_path: Path,
    cfd: dict[str, Any] | None = None,
    *,
    run_name: str = "run",
    parameters: dict[str, Any] | None = None,
) -> AdapterContext:
    project = tmp_path / "project"
    project.mkdir(parents=True, exist_ok=True)
    run_dir = project / "runs" / run_name
    run_dir.mkdir(parents=True, exist_ok=True)
    return AdapterContext(
        project_dir=project,
        run_dir=run_dir,
        spine=_spine(cfd),
        parameters=parameters or {},
    )


def _mock_runtime(
    binaries: dict[str, str],
    on_run: OnRun,
) -> ExecutionRuntime:
    def runner(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        if len(cmd) == 2 and cmd[1] == "-help":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="OpenFOAM 2512\n", stderr=""
            )
        cwd = cast(str | Path, kwargs.get("cwd", "."))
        return on_run(cmd, Path(cwd))

    return ExecutionRuntime(
        which=lambda name: binaries.get(name),
        import_checker=lambda _: (False, None),
        runner=runner,
    )


def _write_mesh(case: Path) -> None:
    mesh = case / "constant" / "polyMesh"
    mesh.mkdir(parents=True, exist_ok=True)
    for name in ("points", "faces", "owner", "neighbour", "boundary"):
        (mesh / name).write_text(f"mock {name}\n", encoding="utf-8")


def _write_surface(case: Path, function: str, value: float) -> None:
    output = case / "postProcessing" / function / "0" / "surfaceFieldValue.dat"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        f"# Time areaAverage(p)\n0 {value:.12e}\n1 {value:.12e}\n",
        encoding="utf-8",
    )


def _write_coefficients(case: Path) -> None:
    output = case / "postProcessing" / "forceCoeffs" / "0" / "coefficient.dat"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        "# Time Cd Cd(f) Cd(r) Cl Cl(f) Cl(r) CmPitch\n"
        "0 0.1 0.04 0.06 0.2 0.1 0.1 0.01\n"
        "1 3.2e-1 1.2e-1 2e-1 8.5e-1 4e-1 4.5e-1 1e-2\n",
        encoding="utf-8",
    )


def _project_case(
    context: AdapterContext, *, application: str = "simpleFoam", mesh: bool = True
) -> Path:
    case = context.project_dir / "case"
    (case / "system").mkdir(parents=True, exist_ok=True)
    (case / "0").mkdir(parents=True, exist_ok=True)
    (case / "constant").mkdir(parents=True, exist_ok=True)
    (case / "system" / "controlDict").write_text(
        f"application {application};\nstartFrom startTime;\nstartTime 0;\n",
        encoding="utf-8",
    )
    (case / "0" / "p").write_text("dimensions [0 2 -2 0 0 0 0];\n", encoding="utf-8")
    (case / "constant" / "transportProperties").write_text(
        "nu 1e-6;\n", encoding="utf-8"
    )
    if mesh:
        _write_mesh(case)
    return case


def test_generated_case_is_complete_and_residual_parser_is_strict() -> None:
    files = stage_openfoam_case(
        solver="simpleFoam",
        inlet_velocity_m_s=0.1,
        kinematic_viscosity_m2_s=1e-6,
        density_kg_m3=1000.0,
        end_time=1000,
        residual_target=1e-6,
    )
    assert {
        "system/blockMeshDict",
        "system/controlDict",
        "system/fvSchemes",
        "system/fvSolution",
        "constant/transportProperties",
        "constant/turbulenceProperties",
        "0/U",
        "0/p",
    } <= set(files)
    assert "fixedProfile" in files["0/U"]
    assert "polynomial" in files["0/U"]
    assert files["0/U"].count("surfaceFieldValue") == 0
    assert files["system/controlDict"].count("surfaceFieldValue") == 2
    assert "simulationType  laminar" in files["constant/turbulenceProperties"]

    log = """
smoothSolver: Solving for Ux, Initial residual = 1e-6, Final residual = 1e-8
smoothSolver: Solving for Uy, Initial residual = 1.E-6, Final residual = 1e-8
GAMG: Solving for p, Initial residual = .5e-6, Final residual = 1e-8
SIMPLE solution converged in 10 iterations
Cd: 999
pressure_drop: 999
"""
    parsed = parse_openfoam_log(log, residual_target=1e-6)
    assert parsed["converged"] == 1.0
    assert parsed["final_residual"] == pytest.approx(1e-6)
    assert parsed["residual_field_count"] == 3.0
    assert "drag_coefficient" not in parsed
    assert "pressure_drop_pa" not in parsed
    assert (
        parse_openfoam_log("SIMPLE solution converged\nCd: 0.2\n")["converged"] == 0.0
    )


def test_real_dat_parsers_use_headers_and_scientific_numbers() -> None:
    surface = parse_openfoam_surface_field_value(
        "# Time areaAverage(p)\n0 1e-4\n1 3.E-4\n"
    )
    assert surface["time"] == 1.0
    assert surface["sample_count"] == 2
    assert surface["columns"] == [
        {"name": "areaAverage(p)", "value": pytest.approx(3e-4)}
    ]

    coefficients = parse_openfoam_force_coeffs(
        "# Time Cd Cd(f) Cd(r) Cl CmPitch\n"
        "0 0.1 0.04 0.06 0.2 0.01\n"
        "1 3.2e-1 1.2e-1 2e-1 8.5e-1 1e-2\n"
    )
    assert coefficients["values"]["drag_coefficient"] == pytest.approx(0.32)
    assert coefficients["values"]["lift_coefficient"] == pytest.approx(0.85)
    assert coefficients["values"]["pitch_moment_coefficient"] == pytest.approx(0.01)
    assert len(coefficients["columns"]) == 3  # Fragment coefficients are not totals.


def test_mock_generated_run_stages_mesh_executes_exact_binaries_and_hashes_outputs(
    tmp_path: Path,
) -> None:
    context = _context(
        tmp_path,
        {
            "solver": "simpleFoam",
            "residual_target": 1e-5,
            "end_time": 20,
        },
    )
    stale = context.run_dir / "stage" / "stale-output.dat"
    stale.parent.mkdir(parents=True)
    stale.write_text("stale", encoding="utf-8")
    calls: list[list[str]] = []

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        binary = Path(cmd[0]).name
        if binary == "blockMesh":
            _write_mesh(cwd)
            return subprocess.CompletedProcess(
                cmd, 0, stdout="mesh written\n", stderr=""
            )
        assert binary == "simpleFoam"
        _write_surface(cwd, "inletPressure", 3e-4)
        _write_surface(cwd, "outletPressure", 0.0)
        return subprocess.CompletedProcess(
            cmd,
            0,
            stdout=(
                "Solving for Ux, Initial residual = 1e-6\n"
                "Solving for Uy, Initial residual = 1.E-6\n"
                "Solving for p, Initial residual = .5e-6\n"
                "SIMPLE solution converged\nCd: 999\n"
            ),
            stderr="",
        )

    runtime = _mock_runtime(
        {
            "blockMesh": "/mock/blockMesh",
            "simpleFoam": "/mock/simpleFoam",
            "foamRun": "/mock/foamRun",
        },
        on_run,
    )
    result = CfdAdapter(runtime=runtime).run(context)

    assert not stale.exists()
    assert [Path(cmd[0]).name for cmd in calls] == ["blockMesh", "simpleFoam"]
    assert result.command == result.metadata["solver_command"]
    assert Path(result.metadata["blockMesh_command"][0]).name == "blockMesh"
    assert result.metrics["pressure_drop"].value == pytest.approx(0.3)
    assert result.metrics["pressure_drop"].unit == "Pa"
    assert result.metrics["converged"].value == 1.0
    assert "drag_coefficient" not in result.metrics
    assert result.metadata["input_hash"]
    assert all(len(artifact.sha256) == 64 for artifact in result.inputs)

    roles = {artifact.role for artifact in result.artifacts}
    assert {
        "solver-report",
        "openfoam-blockmesh-log",
        "openfoam-solver-log",
        "openfoam-output",
    } <= roles
    output = next(
        context.project_dir / artifact.path
        for artifact in result.artifacts
        if artifact.role == "openfoam-output"
        and artifact.path.endswith("inletPressure/0/surfaceFieldValue.dat")
    )
    assert "3.000000000000e-04" in output.read_text(encoding="utf-8")
    report = json.loads(
        (context.run_dir / "openfoam-report.json").read_text(encoding="utf-8")
    )
    assert report["commands"]["solver"] == result.command
    assert report["outputs"][0]["kind"] == "surfaceFieldValue"


def test_project_case_force_coefficients_source_paths_and_no_unneeded_blockmesh(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    context = _context(tmp_path, {"case_dir": "case", "residual_target": 1e-5})
    case = _project_case(context)
    calls: list[list[str]] = []

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        assert Path(cmd[0]).name == "simpleFoam"
        _write_coefficients(cwd)
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Solving for p, Initial residual = 1e-6\n", stderr=""
        )

    runtime = _mock_runtime(
        {"simpleFoam": "/mock/simpleFoam", "blockMesh": "/mock/blockMesh"}, on_run
    )
    adapter = CfdAdapter(runtime=runtime)
    expected_sources = sorted(
        path.relative_to(context.project_dir).as_posix()
        for path in case.rglob("*")
        if path.is_file()
    )
    assert (
        sorted(adapter.source_paths(context.spine, project_dir=context.project_dir))
        == expected_sources
    )

    # Service hashing uses the project root even when the caller is elsewhere.
    monkeypatch.chdir(tmp_path)
    registry = AdapterRegistry()
    registry.register(RustAdapterRouter(adapter))
    service = EngineeringService(context.project_dir, registry=registry)
    hashes = service._source_hashes(context.spine)
    assert set(hashes) == set(expected_sources)
    assert (
        hashes["case/system/controlDict"]
        == hashlib.sha256((case / "system" / "controlDict").read_bytes()).hexdigest()
    )

    result = adapter.run(context)
    assert [Path(cmd[0]).name for cmd in calls] == ["simpleFoam"]
    assert result.metadata["blockMesh_command"] == []
    assert result.metrics["drag_coefficient"].value == pytest.approx(0.32)
    assert result.metrics["lift_coefficient"].value == pytest.approx(0.85)
    assert result.metrics["converged"].value == 1.0


@pytest.mark.parametrize("solver", ["foamRun", "chtMultiRegionSimpleFoam"])
def test_generated_non_simple_solvers_fail_closed(tmp_path: Path, solver: str) -> None:
    context = _context(tmp_path, {"solver": solver})
    with pytest.raises(AdapterError, match="project-owned case"):
        CfdAdapter(runtime=ExecutionRuntime(which=lambda _: None)).run(context)


def test_case_validation_rejects_mismatch_missing_mesh_escape_and_symlinks(
    tmp_path: Path,
) -> None:
    mismatch = _context(
        tmp_path / "mismatch", {"case_dir": "case", "solver": "foamRun"}
    )
    _project_case(mismatch)
    with pytest.raises(AdapterError, match="does not match"):
        CfdAdapter(runtime=ExecutionRuntime(which=lambda _: None)).run(mismatch)

    missing_mesh = _context(tmp_path / "missing", {"case_dir": "case"})
    _project_case(missing_mesh, mesh=False)
    with pytest.raises(AdapterError, match="requires a mesh"):
        CfdAdapter(runtime=ExecutionRuntime(which=lambda _: None)).run(missing_mesh)

    escape = _context(tmp_path / "escape", {"case_dir": "../outside"})
    with pytest.raises(AdapterError, match="project-relative"):
        CfdAdapter(runtime=ExecutionRuntime(which=lambda _: None)).run(escape)

    linked = _context(tmp_path / "linked", {"case_dir": "case"})
    case = _project_case(linked)
    outside = tmp_path / "outside.txt"
    outside.write_text("outside", encoding="utf-8")
    os.symlink(outside, case / "linked-input")
    with pytest.raises(AdapterError, match="symlink"):
        CfdAdapter(runtime=ExecutionRuntime(which=lambda _: None)).run(linked)


def test_selected_native_solver_never_falls_back_to_another_binary(
    tmp_path: Path,
) -> None:
    context = _context(
        tmp_path,
        {"case_dir": "case"},
        parameters={"backend": "native"},
    )
    _project_case(context, application="simpleFoam")
    calls: list[list[str]] = []

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="wrong solver\n", stderr="")

    runtime = _mock_runtime(
        {"foamRun": "/mock/foamRun", "blockMesh": "/mock/blockMesh"}, on_run
    )
    result = CfdAdapter(runtime=runtime).run(context)
    assert result.metadata["available"] is False
    assert result.metadata["solver"] == "simpleFoam"
    assert calls == []


def test_nonconvergence_and_missing_physical_outputs_fail_closed(
    tmp_path: Path,
) -> None:
    def runtime_with_outputs(with_outputs: bool) -> ExecutionRuntime:
        def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
            if with_outputs:
                _write_coefficients(cwd)
            return subprocess.CompletedProcess(
                cmd, 0, stdout="Solving for p, Initial residual = 1e-2\n", stderr=""
            )

        return _mock_runtime({"simpleFoam": "/mock/simpleFoam"}, on_run)

    default_context = _context(
        tmp_path / "default", {"case_dir": "case", "residual_target": 1e-6}
    )
    _project_case(default_context)
    with pytest.raises(AdapterError, match="did not converge"):
        CfdAdapter(runtime=runtime_with_outputs(True)).run(default_context)

    allowed_context = _context(
        tmp_path / "allowed",
        {"case_dir": "case", "residual_target": 1e-6, "require_converged": False},
    )
    _project_case(allowed_context)
    allowed = CfdAdapter(runtime=runtime_with_outputs(True)).run(allowed_context)
    assert allowed.metrics["converged"].value == 0.0
    assert allowed.metrics["drag_coefficient"].value == pytest.approx(0.32)

    empty_context = _context(
        tmp_path / "empty",
        {"case_dir": "case", "residual_target": 1e-6, "require_converged": False},
    )
    _project_case(empty_context)
    with pytest.raises(AdapterError, match="no supported physical output metrics"):
        CfdAdapter(runtime=runtime_with_outputs(False)).run(empty_context)


def _real_openfoam_available() -> bool:
    if shutil.which("simpleFoam") and shutil.which("blockMesh"):
        return True
    docker = shutil.which("docker")
    if not docker:
        return False
    try:
        inspected = subprocess.run(
            [docker, "image", "inspect", OPENFOAM_DOCKER_IMAGE],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return inspected.returncode == 0


def test_nonfinite_residuals_are_rejected() -> None:
    for value in ("nan", "inf", "1e999"):
        with pytest.raises(AdapterError, match="residual"):
            parse_openfoam_log(f"Solving for p, Initial residual = {value}\n")


@pytest.mark.parametrize(
    ("extra", "message"),
    [
        ("startFrom latestTime;", "restart/latestTime"),
        ('#include "/outside/dictionary"', "Unsafe OpenFOAM include"),
        ("#codeStream", "Active OpenFOAM case code"),
        ("functions { bad { type coded; } }", "Active OpenFOAM case code"),
    ],
)
def test_case_rejects_ambiguous_restart_and_active_or_escaping_content(
    tmp_path: Path, extra: str, message: str
) -> None:
    context = _context(tmp_path, {"case_dir": "case"})
    case = _project_case(context)
    (case / "system" / "controlDict").write_text(
        "application simpleFoam;\nstartFrom startTime;\nstartTime 0;\n" + extra + "\n",
        encoding="utf-8",
    )
    with pytest.raises(AdapterError, match=message):
        CfdAdapter(runtime=ExecutionRuntime(which=lambda _: None)).run(context)


def test_pressure_drop_rejects_mismatched_sample_times(tmp_path: Path) -> None:
    context = _context(tmp_path, {"case_dir": "case"})
    _project_case(context)

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        for function, time, value in (
            ("inletPressure", 1, 0.2),
            ("outletPressure", 2, 0.1),
        ):
            output = cwd / "postProcessing" / function / "0" / "surfaceFieldValue.dat"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(
                f"# Time areaAverage(p)\n{time} {value}\n", encoding="utf-8"
            )
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Solving for p, Initial residual = 1e-6\n", stderr=""
        )

    runtime = _mock_runtime({"simpleFoam": "/mock/simpleFoam"}, on_run)
    with pytest.raises(AdapterError, match="different times"):
        CfdAdapter(runtime=runtime).run(context)


def test_area_integrate_pressure_has_integral_units_not_pressure_units(
    tmp_path: Path,
) -> None:
    context = _context(tmp_path, {"case_dir": "case"})
    _project_case(context)

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        output = (
            cwd / "postProcessing" / "inletPressure" / "0" / "surfaceFieldValue.dat"
        )
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text("# Time areaIntegrate(p)\n1 0.2\n", encoding="utf-8")
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Solving for p, Initial residual = 1e-6\n", stderr=""
        )

    runtime = _mock_runtime({"simpleFoam": "/mock/simpleFoam"}, on_run)
    result = CfdAdapter(runtime=runtime).run(context)
    assert result.metrics["inletpressure_p"].unit == "m**4/s**2"
    assert "pressure_drop" not in result.metrics


def test_runtime_case_parameters_are_hashed_and_rechecked_on_inspection(
    tmp_path: Path,
) -> None:
    context = _context(tmp_path)
    case = _project_case(context)
    (context.project_dir / "spine.yaml").write_text(
        yaml.safe_dump(context.spine.model_dump(mode="json"), sort_keys=False),
        encoding="utf-8",
    )

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        _write_coefficients(cwd)
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Solving for p, Initial residual = 1e-6\n", stderr=""
        )

    adapter = CfdAdapter(
        runtime=_mock_runtime({"simpleFoam": "/mock/simpleFoam"}, on_run)
    )
    registry = AdapterRegistry()
    registry.register(adapter)
    service = EngineeringService(context.project_dir, registry=registry)
    payload = service.run("cfd", parameters={"case_dir": "case", "backend": "native"})
    record = json.loads(
        (context.project_dir / "runs" / payload["run_id"] / "run.json").read_text(
            encoding="utf-8"
        )
    )
    assert record["metadata"]["source_parameters"]["case_dir"] == "case"
    assert "case/system/controlDict" in record["source_hashes"]
    summary = next(
        item
        for item in service.inspect()["runs"]
        if item["run_id"] == payload["run_id"]
    )
    assert summary["stale"] is False

    (case / "constant" / "transportProperties").write_text(
        "nu 2e-6;\n", encoding="utf-8"
    )
    summary = next(
        item
        for item in service.inspect()["runs"]
        if item["run_id"] == payload["run_id"]
    )
    assert summary["stale"] is True
    assert "Run input changed" in summary["provenance_issue"]


@pytest.mark.slow
@pytest.mark.parity
def test_real_openfoam_plane_channel_known_answer(tmp_path: Path) -> None:
    if not _real_openfoam_available():
        pytest.skip(
            "requires native simpleFoam + blockMesh or the exact pinned local OpenFOAM Docker image"
        )
    project = tmp_path / "project"
    project.mkdir()
    spine_data = {
        "schema_version": 1,
        "project": {"name": "real-channel", "default_length_unit": "m"},
        "root": {"id": "root", "kind": "system"},
        "metadata": {
            "cfd": {
                "solver": "simpleFoam",
                "inlet_velocity": {"value": 0.1, "unit": "m/s"},
                "kinematic_viscosity": {"value": 1e-6, "unit": "m**2/s"},
                "density": {"value": 1000, "unit": "kg/m**3"},
                "channel_height": {"value": 0.02, "unit": "m"},
                "channel_length": {"value": 0.1, "unit": "m"},
                "mesh_x": 100,
                "mesh_y": 40,
                "end_time": 1000,
                "residual_target": 1e-6,
            }
        },
    }
    (project / "spine.yaml").write_text(
        yaml.safe_dump(spine_data, sort_keys=False), encoding="utf-8"
    )
    registry = AdapterRegistry()
    registry.register(CfdAdapter())
    result = EngineeringService(project, registry=registry).run("cfd")

    assert result["status"] == "succeeded"
    assert result["metrics"]["converged"]["value"] == 1.0
    assert result["metrics"]["final_residual"]["value"] <= 1e-6
    pressure_drop = result["metrics"]["pressure_drop"]["value"]
    # First-order upwind on 100x40 cells gives about 1% discretization error
    # here.  Five percent catches wrong density/profile physics without
    # confusing ordinary mesh and OpenFOAM-version discretization changes.
    assert pressure_drop == pytest.approx(0.3, rel=0.05)

    run_dir = project / "runs" / result["run_id"]
    report = json.loads((run_dir / "openfoam-report.json").read_text(encoding="utf-8"))
    assert report["parsed_log"]["converged"] == 1.0
    assert Path(report["commands"]["solver"][0]).name in ("simpleFoam", "docker")
    assert report["commands"]["blockMesh"]
    output_artifacts = [
        a for a in result["artifacts"] if a["role"] == "openfoam-output"
    ]
    assert any(
        a["path"].endswith("inletPressure/0/surfaceFieldValue.dat")
        for a in output_artifacts
    )
    assert any(
        a["path"].endswith("outletPressure/0/surfaceFieldValue.dat")
        for a in output_artifacts
    )
    for artifact in output_artifacts:
        path = project / artifact["path"]
        assert hashlib.sha256(path.read_bytes()).hexdigest() == artifact["sha256"]
        data_lines = [
            line
            for line in path.read_text(encoding="utf-8").splitlines()
            if line and not line.startswith("#")
        ]
        assert data_lines
        float(data_lines[-1].split()[0])
        float(data_lines[-1].split()[1])
    saved_run = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
    assert saved_run["metrics"]["pressure_drop"]["value"] == pytest.approx(
        pressure_drop
    )
    print(
        f"Real OpenFOAM: pressure_drop={pressure_drop:.9f} Pa, "
        f"final_residual={result['metrics']['final_residual']['value']:.6g}, "
        f"backend={result['backend']}"
    )
