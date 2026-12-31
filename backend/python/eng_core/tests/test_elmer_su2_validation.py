"""Offline contract tests and real known-answer validation for Elmer and SU2."""

from __future__ import annotations

import csv
import hashlib
import json
import os
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast
from urllib.request import urlopen

import pytest
import yaml
from eng_core.adapters.base import AdapterContext, AdapterError
from eng_core.adapters.cfd_adapter import CfdAdapter
from eng_core.adapters.elmer_adapter import (
    MultiphysicsAdapter,
    parse_elmer_outputs,
    parse_elmer_profile,
)
from eng_core.adapters.runtime import ExecutionRuntime
from eng_core.adapters.su2_adapter import parse_su2_history_csv
from eng_core.models import Spine
from eng_core.service import EngineeringService

ELMER_SOLVER = shutil.which("ElmerSolver")
ELMER_GRID = shutil.which("ElmerGrid")
if ELMER_GRID is None and ELMER_SOLVER is not None:
    sibling = Path(ELMER_SOLVER).resolve().parent / "ElmerGrid"
    ELMER_GRID = str(sibling) if sibling.is_file() else None


ELMER_SIF = """Header
  Check Keywords Warn
  Mesh DB "." "mesh"
  Include Path ""
  Results Directory ""
End

Simulation
  Max Output Level = 5
  Coordinate System = Cartesian 1D
  Simulation Type = Steady State
  Steady State Max Iterations = 1
  Output Intervals = 1
  Post File = "case.vtu"
End

Body 1
  Name = "Rod"
  Target Bodies(1) = 1
  Equation = 1
  Material = 1
End

Equation 1
  Name = "SteadyHeatConduction"
  Active Solvers(1) = 1
End

Solver 1
  Exec Solver = Always
  Equation = "Heat Equation"
  Procedure = "HeatSolve" "HeatSolver"
  Variable = "Temperature"
  Variable Dofs = 1
  Linear System Solver = "Direct"
  Linear System Direct Method = "Umfpack"
  Linear System Abort Not Converged = True
  Steady State Convergence Tolerance = 1.0e-12
  Nonlinear System Convergence Tolerance = 1.0e-12
  Nonlinear System Max Iterations = 1
  Optimize Bandwidth = False
End

Solver 2
  Exec Solver = After Simulation
  Equation = "SaveLine"
  Procedure = "SaveData" "SaveLine"
  Filename = "profile.dat"
  Polyline Coordinates(2,1) = 0.0 1.0
  Polyline Divisions(1) = 8
  Variable 1 = "Temperature"
End

Material 1
  Name = "ConstantConductivity"
  Heat Conductivity = 2.5
  Density = 1.0
  Heat Capacity = 1.0
End

Boundary Condition 1
  Name = "LeftFixedTemperature"
  Target Boundaries(1) = 1
  Temperature = 100.0
End

Boundary Condition 2
  Name = "RightFixedTemperature"
  Target Boundaries(1) = 2
  Temperature = 20.0
End
"""

ELMER_MESH_GRD = """***** Minimal deterministic 1D rod; syntax follows official elmergrid/examples/line.grd *****
Version = 210903
Coordinate System = Cartesian 1D
Subcell Divisions in 1D = 1
Subcell Limits 1 = 0.0 1.0
Material Structure in 1D
  1
End
Materials Interval = 1 1
Boundary Definitions
! type     out      int     double
  1        -1       1       1
  2        -2       1       1
End
Numbering = Horizontal
Element Degree = 1
Element Innernodes = False
Triangles = False
Surface Elements = 8
Element Divisions 1 = 8
Element Ratios 1 = 1
Element Densities 1 = 1
"""

SU2_CFG = """SOLVER= EULER
MATH_PROBLEM= DIRECT
MACH_NUMBER= 0.8
AOA= 1.25
FREESTREAM_PRESSURE= 101325.0
FREESTREAM_TEMPERATURE= 288.15
MARKER_EULER= ( airfoil )
MARKER_FAR= ( farfield )
MARKER_MONITORING= ( airfoil )
MESH_FILENAME= mesh.su2
MESH_FORMAT= SU2
TABULAR_FORMAT= CSV
CONV_FILENAME= history
HISTORY_OUTPUT= (ITER, RMS_RES, LIFT, DRAG)
CONV_RESIDUAL_MINVAL= -12
ITER= 100
"""

SU2_HISTORY = """"Iteration","rms[Rho]","CD","CL"
0,-1.0,0.05,0.40
20,-12.1,0.026,0.52
"""


def _make_project(
    tmp_path: Path,
    adapter: str,
    config: dict[str, Any],
    requirements: list[dict[str, Any]] | None = None,
) -> Path:
    project = tmp_path / "project"
    project.mkdir(parents=True, exist_ok=True)
    spine = {
        "schema_version": 1,
        "project": {"name": "solver-validation", "default_length_unit": "mm"},
        "root": {"id": "root", "kind": "system", "requirements": requirements or []},
        "metadata": {adapter: config},
    }
    (project / "spine.yaml").write_text(
        yaml.safe_dump(spine, sort_keys=False), encoding="utf-8"
    )
    return project


def _context(project: Path) -> AdapterContext:
    run_dir = project / "runs" / "contract"
    run_dir.mkdir(parents=True, exist_ok=True)
    spine = Spine.model_validate(
        yaml.safe_load((project / "spine.yaml").read_text(encoding="utf-8"))
    )
    return AdapterContext(
        project_dir=project,
        run_dir=run_dir,
        spine=spine,
        parameters={"backend": "native"},
    )


_RunCallback = Callable[[list[str], Path], subprocess.CompletedProcess[str] | None]


def _runtime(
    binary: str,
    on_run: _RunCallback,
    *,
    version_returncode: int = 0,
    version_stdout: str | None = None,
) -> ExecutionRuntime:
    def runner(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if len(cmd) >= 2 and cmd[1] in ("--version", "--help"):
            return subprocess.CompletedProcess(
                cmd,
                version_returncode,
                stdout=version_stdout or f"{binary} 1.0\n",
                stderr="",
            )
        return cast(
            subprocess.CompletedProcess[str],
            on_run(cmd, Path(kwargs.get("cwd", "."))),
        )

    return ExecutionRuntime(
        which=lambda name: f"/mock/{name}" if name == binary else None,
        import_checker=lambda _: (False, None),
        runner=runner,
    )


def _write_elmer_inputs(project: Path) -> None:
    (project / "case.sif").write_text(ELMER_SIF, encoding="utf-8")
    mesh = project / "mesh"
    mesh.mkdir(exist_ok=True)
    for name in ("mesh.header", "mesh.nodes", "mesh.elements", "mesh.boundary"):
        (mesh / name).write_text(f"{name} test fixture\n", encoding="utf-8")


def _write_su2_inputs(project: Path, config_text: str = SU2_CFG) -> None:
    (project / "case.cfg").write_text(config_text, encoding="utf-8")
    (project / "mesh.su2").write_text("SU2 mesh test fixture\n", encoding="utf-8")


def test_elmer_requires_project_sif_and_complete_mesh(tmp_path: Path) -> None:
    project = _make_project(tmp_path, "multiphysics", {})
    with pytest.raises(AdapterError, match="sif_file"):
        MultiphysicsAdapter(runtime=_runtime("ElmerSolver", lambda *_: None)).run(
            _context(project)
        )

    project = _make_project(tmp_path, "multiphysics", {"sif_file": "case.sif"})
    _write_elmer_inputs(project)
    (project / "mesh" / "mesh.boundary").unlink()
    with pytest.raises(AdapterError, match="mesh.boundary"):
        MultiphysicsAdapter(runtime=_runtime("ElmerSolver", lambda *_: None)).run(
            _context(project)
        )


@pytest.mark.parametrize(
    ("metadata", "message"),
    [
        ({"sif_file": "case.sif", "profile_file": "profile.dat"}, "profile_variable"),
        ({"sif_file": "case.sif", "expected_samples": 9}, "require profile_file"),
    ],
)
def test_elmer_rejects_invalid_profile_config_before_execution(
    tmp_path: Path, metadata: dict[str, Any], message: str
) -> None:
    project = _make_project(tmp_path, "multiphysics", metadata)
    _write_elmer_inputs(project)
    executions = []
    runtime = _runtime("ElmerSolver", lambda cmd, cwd: executions.append(cmd))
    with pytest.raises(AdapterError, match=message):
        MultiphysicsAdapter(runtime=runtime).run(_context(project))
    assert executions == []


def test_elmer_mock_run_stages_mesh_and_extra_inputs(tmp_path: Path) -> None:
    project = _make_project(
        tmp_path,
        "multiphysics",
        {"sif_file": "case.sif", "input_files": ["extra.txt"]},
    )
    _write_elmer_inputs(project)
    (project / "extra.txt").write_text("additional case input\n", encoding="utf-8")

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        assert (cwd / "case.sif").is_file()
        assert (cwd / "ELMERSOLVER_STARTINFO").read_text(
            encoding="utf-8"
        ) == "case.sif\n"
        assert (cwd / "extra.txt").is_file()
        for name in ("mesh.header", "mesh.nodes", "mesh.elements", "mesh.boundary"):
            assert (cwd / "mesh" / name).is_file()
        return subprocess.CompletedProcess(
            cmd,
            0,
            stdout="Steady state iteration: 1\nRelative Change: 1e-6\nmax_temperature: 350.0\nMAIN: *** Elmer Solver: ALL DONE ***\n",
            stderr="",
        )

    result = MultiphysicsAdapter(runtime=_runtime("ElmerSolver", on_run)).run(
        _context(project)
    )
    assert result.metrics["max_temperature"].value == pytest.approx(350.0)
    assert result.metadata["completion_marker"] is True
    assert {artifact.role for artifact in result.inputs} == {
        "elmer-sif",
        "elmer-mesh",
        "elmer-input",
    }


@pytest.mark.parametrize(
    ("stdout", "message"),
    [
        ("max_temperature: 350.0\n", "ALL DONE"),
        (
            "MAIN: *** Elmer Solver: ALL DONE ***\n",
            "without supported physical metrics",
        ),
    ],
)
def test_elmer_rejects_incomplete_or_metric_free_success(
    tmp_path: Path, stdout: str, message: str
) -> None:
    project = _make_project(tmp_path, "multiphysics", {"sif_file": "case.sif"})
    _write_elmer_inputs(project)
    runtime = _runtime(
        "ElmerSolver",
        lambda cmd, cwd: subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr=""),
    )
    with pytest.raises(AdapterError, match=message):
        MultiphysicsAdapter(runtime=runtime).run(_context(project))


def test_elmer_profile_parser_and_version_banner() -> None:
    names = """Data on different columns
  1: Call count
  2: Boundary condition
  3: Node index
  4: coordinate 1
  5: coordinate 2
  6: coordinate 3
  7: temperature
"""
    profile = """1 1 0 0.0 0.0 0.0 100.0
1 1 1 0.5 0.0 0.0 60.0
1 1 2 1.0 0.0 0.0 20.0
"""
    parsed = parse_elmer_profile(profile, names, "temperature", expected_samples=3)
    assert parsed["column"] == 7
    assert parsed["values"] == [100.0, 60.0, 20.0]
    with pytest.raises(AdapterError, match="expected 4"):
        parse_elmer_profile(profile, names, "temperature", expected_samples=4)

    runtime = _runtime(
        "ElmerSolver",
        lambda *_: None,
        version_returncode=1,
        version_stdout="ELMER SOLVER (v 26.2) STARTED AT: 2026/12/27 18:00:00\n",
    )
    availability = MultiphysicsAdapter(runtime=runtime).probe_availability(
        backend="native"
    )
    assert availability.available is True
    assert availability.version == "26.2"

    parsed_output = parse_elmer_outputs(
        "Steady state iteration: 1\nRelative Change : 2.0\n"
    )
    assert parsed_output["solver_iterations"] == 1.0
    assert parsed_output["relative_change"] == 2.0


def test_su2_requires_complete_project_config(tmp_path: Path) -> None:
    project = _make_project(tmp_path, "aerodynamics", {})
    adapter = CfdAdapter(
        name="aerodynamics",
        implementation_name="su2",
        runtime=_runtime("SU2_CFD", lambda *_: None),
    )
    with pytest.raises(AdapterError, match="config_file"):
        adapter.run(_context(project))

    missing_markers = SU2_CFG.replace("MARKER_EULER= ( airfoil )\n", "").replace(
        "MARKER_FAR= ( farfield )\n", ""
    )
    project = _make_project(tmp_path, "aerodynamics", {"config_file": "case.cfg"})
    _write_su2_inputs(project, missing_markers)
    with pytest.raises(AdapterError, match="physical boundary marker"):
        adapter.run(_context(project))

    missing_history = SU2_CFG.replace(
        "HISTORY_OUTPUT= (ITER, RMS_RES, LIFT, DRAG)",
        "SCREEN_OUTPUT= (ITER, LIFT, DRAG)\nHISTORY_OUTPUT= (ITER, RMS_RES)",
    )
    project = _make_project(tmp_path, "aerodynamics", {"config_file": "case.cfg"})
    _write_su2_inputs(project, missing_history)
    with pytest.raises(AdapterError, match="HISTORY_OUTPUT"):
        adapter.run(_context(project))


def test_su2_mock_run_stages_mesh_and_parses_log10_residuals(tmp_path: Path) -> None:
    project = _make_project(
        tmp_path,
        "aerodynamics",
        {"config_file": "case.cfg", "input_files": ["extra.txt"]},
    )
    _write_su2_inputs(project)
    (project / "extra.txt").write_text("additional case input\n", encoding="utf-8")

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        assert (cwd / "case.cfg").is_file()
        assert (cwd / "mesh.su2").is_file()
        assert (cwd / "extra.txt").is_file()
        (cwd / "history.csv").write_text(SU2_HISTORY, encoding="utf-8")
        return subprocess.CompletedProcess(
            cmd, 0, stdout="All convergence criteria satisfied\n", stderr=""
        )

    adapter = CfdAdapter(
        name="aerodynamics",
        implementation_name="su2",
        runtime=_runtime("SU2_CFD", on_run),
    )
    result = adapter.run(_context(project))
    assert result.metrics["lift_coefficient"].value == pytest.approx(0.52)
    assert result.metrics["drag_coefficient"].value == pytest.approx(0.026)
    assert result.metrics["lift_to_drag"].value == pytest.approx(20.0)
    assert result.metrics["final_residual_log10"].value == pytest.approx(-12.1)
    assert result.metrics["iterations"].value == 20.0
    assert result.metrics["converged"].value == 1.0
    assert result.metadata["residual_semantics"] == "log10"


def test_su2_rejects_nonconvergence_unless_explicitly_allowed(tmp_path: Path) -> None:
    history = SU2_HISTORY.replace("-12.1", "-2.0")

    def on_run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "history.csv").write_text(history, encoding="utf-8")
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Maximum iterations reached\n", stderr=""
        )

    project = _make_project(tmp_path, "aerodynamics", {"config_file": "case.cfg"})
    _write_su2_inputs(project)
    adapter = CfdAdapter(
        name="aerodynamics",
        implementation_name="su2",
        runtime=_runtime("SU2_CFD", on_run),
    )
    with pytest.raises(AdapterError, match="did not converge"):
        adapter.run(_context(project))

    project = _make_project(
        tmp_path,
        "aerodynamics",
        {"config_file": "case.cfg", "require_converged": False},
    )
    _write_su2_inputs(project)
    adapter = CfdAdapter(
        name="aerodynamics",
        implementation_name="su2",
        runtime=_runtime("SU2_CFD", on_run),
    )
    result = adapter.run(_context(project))
    assert result.metrics["converged"].value == 0.0
    assert result.metadata["converged"] is False


def test_su2_zero_log10_residual_is_not_converged() -> None:
    parsed = parse_su2_history_csv(
        SU2_HISTORY.replace("-12.1", "0.0"), residual_log10_threshold=-4.0
    )
    assert parsed["final_residual_log10"] == 0.0
    assert parsed["converged"] == 0.0


@pytest.mark.skipif(
    ELMER_SOLVER is None or ELMER_GRID is None,
    reason="real ElmerSolver and ElmerGrid are not installed",
)
@pytest.mark.parity
def test_elmer_real_known_answer_temperature_and_flux(tmp_path: Path) -> None:
    """Predicted T(x)=100-80x K and qx=200 W/m²; accept max error <= 1e-9 K."""
    requirements = [
        {
            "id": "REQ-ELMER-MIN",
            "description": "Cold boundary temperature",
            "category": "other",
            "metric": "min_temperature",
            "adapter": "multiphysics",
            "operator": "==",
            "target": {"value": 20.0, "unit": "K"},
            "tolerance": {"value": 1e-6, "unit": "K"},
        },
        {
            "id": "REQ-ELMER-MAX",
            "description": "Hot boundary temperature",
            "category": "other",
            "metric": "max_temperature",
            "adapter": "multiphysics",
            "operator": "==",
            "target": {"value": 100.0, "unit": "K"},
            "tolerance": {"value": 1e-6, "unit": "K"},
        },
    ]
    project = _make_project(
        tmp_path,
        "multiphysics",
        {
            "sif_file": "case.sif",
            "profile_file": "profile.dat",
            "profile_variable": "temperature",
            "expected_samples": 9,
        },
        requirements,
    )
    (project / "case.sif").write_text(ELMER_SIF, encoding="utf-8")
    (project / "mesh.grd").write_text(ELMER_MESH_GRD, encoding="utf-8")
    grid = subprocess.run(
        [ELMER_GRID or "ElmerGrid", "1", "2", "mesh"],
        cwd=project,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert grid.returncode == 0, grid.stdout + grid.stderr

    result = EngineeringService(project).run("multiphysics", backend="native")
    assert result["status"] == "succeeded"
    assert result["verification_status"] == "pass"
    assert result["metrics"]["min_temperature"]["value"] == pytest.approx(20.0)
    assert result["metrics"]["max_temperature"]["value"] == pytest.approx(100.0)

    artifact = next(
        item for item in result["artifacts"] if item["role"] == "elmer-profile"
    )
    rows = [
        [float(value) for value in line.split()]
        for line in (project / artifact["path"])
        .read_text(encoding="utf-8")
        .splitlines()
        if line.strip()
    ]
    assert len(rows) == 9
    errors = [abs(row[6] - (100.0 - 80.0 * row[3])) for row in rows]
    assert max(errors) <= 1e-9
    fluxes = [
        -2.5
        * (rows[index + 1][6] - rows[index][6])
        / (rows[index + 1][3] - rows[index][3])
        for index in range(len(rows) - 1)
    ]
    assert fluxes == pytest.approx([200.0] * 8, abs=1e-9)


def _download_pinned(url: str, expected_sha256: str) -> bytes:
    with urlopen(url, timeout=60) as response:  # noqa: S310 - fixed official HTTPS URLs in this test
        data: bytes = response.read()
    assert hashlib.sha256(data).hexdigest() == expected_sha256
    return data


@pytest.mark.skipif(
    os.environ.get("ENG_BENCH_RUN_NETWORK_SOLVER_TESTS") != "1",
    reason="opt-in network solver validation; set ENG_BENCH_RUN_NETWORK_SOLVER_TESTS=1",
)
@pytest.mark.skipif(
    shutil.which("SU2_CFD") is None, reason="real SU2_CFD is not installed"
)
@pytest.mark.parity
def test_su2_real_official_naca0012_regression(tmp_path: Path) -> None:
    """Official v8.6.0 regression: iteration 20 CL/CD and residuals to six digits."""
    config_url = "https://raw.githubusercontent.com/su2code/SU2/v8.6.0/TestCases/euler/naca0012/inv_NACA0012.cfg"
    mesh_url = "https://raw.githubusercontent.com/su2code/SU2/v8.6.0/QuickStart/mesh_NACA0012_inv.su2"
    config_hash = "ef5ae43fb9249202d09c8c07057bf9b3a3f87978dcd1190ea081d00ba90f8943"
    mesh_hash = "9094b51c2628d3bb4c865d774b2308dbb59a213ad19c007cfcd7d57e7aaeebeb"
    config_data = _download_pinned(config_url, config_hash)
    mesh_data = _download_pinned(mesh_url, mesh_hash)
    (tmp_path / "source-manifest.json").write_text(
        json.dumps(
            {
                "repository": "https://github.com/su2code/SU2",
                "tag": "v8.6.0",
                "license": "LGPL-2.1-or-later",
                "config_url": config_url,
                "config_sha256": config_hash,
                "mesh_url": mesh_url,
                "mesh_sha256": mesh_hash,
                "local_change": "append HISTORY_OUTPUT=(ITER,RMS_RES,LIFT,DRAG)",
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    requirements = [
        {
            "id": "REQ-SU2-CONVERGED",
            "description": "Official NACA0012 case converges",
            "category": "other",
            "metric": "converged",
            "adapter": "aerodynamics",
            "operator": "==",
            "target": {"value": 1.0, "unit": "count"},
        }
    ]
    project = _make_project(
        tmp_path,
        "aerodynamics",
        {"config_file": "inv_NACA0012.cfg", "timeout_seconds": 120},
        requirements,
    )
    config_text = config_data.decode("utf-8")
    assert "HISTORY_OUTPUT" not in config_text
    (project / "inv_NACA0012.cfg").write_text(
        config_text + "\nHISTORY_OUTPUT= (ITER, RMS_RES, LIFT, DRAG)\n",
        encoding="utf-8",
    )
    (project / "mesh_NACA0012_inv.su2").write_bytes(mesh_data)

    result = EngineeringService(project).run("aerodynamics", backend="native")
    assert result["status"] == "succeeded"
    assert result["verification_status"] == "pass"
    assert result["metrics"]["converged"]["value"] == 1.0
    assert result["metrics"]["iterations"]["value"] == pytest.approx(247.0, abs=1.0)
    assert result["metrics"]["lift_coefficient"]["value"] == pytest.approx(
        0.328486214, abs=1e-6
    )
    assert result["metrics"]["drag_coefficient"]["value"] == pytest.approx(
        0.02148054553, abs=1e-8
    )

    artifact = next(
        item for item in result["artifacts"] if item["role"] == "su2-history"
    )
    with (project / artifact["path"]).open(newline="", encoding="utf-8") as handle:
        rows = [
            {
                key.strip().strip('"').strip(): value.strip()
                for key, value in row.items()
            }
            for row in csv.DictReader(handle)
        ]
    iteration20 = next(row for row in rows if row["Inner_Iter"] == "20")
    assert float(iteration20["CL"]) == pytest.approx(0.296154, abs=5e-7)
    assert float(iteration20["CD"]) == pytest.approx(0.016890, abs=5e-7)
    assert float(iteration20["rms[Rho]"]) == pytest.approx(-4.160287, abs=5e-7)
    assert float(iteration20["rms[RhoE]"]) == pytest.approx(-3.553906, abs=5e-7)
