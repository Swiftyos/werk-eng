"""Unit and end-to-end tests for ExecutionRuntime and all 13 new engineering adapters."""

from __future__ import annotations

import json
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import yaml
from eng_core.adapters.base import (
    AdapterContext,
    AdapterError,
    AdapterRegistry,
    AdapterResult,
)
from eng_core.adapters.blender_adapter import ModelingAdapter
from eng_core.adapters.calculix_adapter import (
    StructuralAnalysisAdapter,
    generate_calculix_inp,
    parse_calculix_dat,
    parse_calculix_frd,
)
from eng_core.adapters.cfd_adapter import CfdAdapter
from eng_core.adapters.gmsh_adapter import MeshingAdapter, parse_msh_stats
from eng_core.adapters.kicad_adapter import (
    PcbDesignAdapter,
    extract_kicad_drc_diagnostics,
    extract_kicad_erc_diagnostics,
    parse_kicad_drc,
    parse_kicad_erc,
    summarize_kicad_diagnostics,
)
from eng_core.adapters.mdo_adapter import (
    MDOAdapter,
    latin_hypercube,
    safe_eval_expr,
)
from eng_core.adapters.nec2_adapter import (
    AntennaAnalysisAdapter,
    generate_nec2_deck,
    parse_nec2_output,
)
from eng_core.adapters.openems_adapter import ElectromagneticsAdapter
from eng_core.adapters.openfoam_adapter import parse_openfoam_log, stage_openfoam_case
from eng_core.adapters.registry import default_registry
from eng_core.adapters.runtime import (
    AdapterAvailability,
    ExecutionRuntime,
    ExecutionSpec,
)
from eng_core.adapters.spice_adapter import (
    CircuitSimAdapter,
    build_spice_netlist,
    parse_spice_measurements,
)
from eng_core.models import Quantity, Spine
from eng_core.service import EngineeringService


def _make_project(
    tmp_path: Path,
    *,
    metadata: dict[str, Any] | None = None,
    requirements: list[dict[str, Any]] | None = None,
) -> Path:
    project_dir = tmp_path / "proj"
    project_dir.mkdir(parents=True, exist_ok=True)
    spine_data = {
        "schema_version": 1,
        "project": {"name": "adapter-test", "default_length_unit": "mm"},
        "root": {
            "id": "root",
            "kind": "system",
            "requirements": requirements or [],
        },
        "metadata": metadata or {},
    }
    (project_dir / "spine.yaml").write_text(
        yaml.safe_dump(spine_data, sort_keys=False), encoding="utf-8"
    )
    return project_dir


def _make_context(
    project_dir: Path, *, parameters: dict[str, Any] | None = None
) -> AdapterContext:
    run_dir = project_dir / "runs" / "test_run"
    run_dir.mkdir(parents=True, exist_ok=True)
    spine = Spine.model_validate(
        yaml.safe_load((project_dir / "spine.yaml").read_text(encoding="utf-8"))
    )
    return AdapterContext(
        project_dir=project_dir,
        run_dir=run_dir,
        spine=spine,
        parameters=parameters or {},
    )


def _unavailable_runtime() -> ExecutionRuntime:
    return ExecutionRuntime(
        which=lambda _: None,
        import_checker=lambda _: (False, None),
    )


def _mock_runtime(
    *,
    binary_map: dict[str, str],
    on_run: Callable[[list[str], Path], subprocess.CompletedProcess[str]],
    import_map: dict[str, str] | None = None,
) -> ExecutionRuntime:
    imports = import_map or {}

    def _which(name: str) -> str | None:
        return binary_map.get(name)

    def _import(pkg: str) -> tuple[bool, str | None]:
        return (True, imports[pkg]) if pkg in imports else (False, None)

    def _runner(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if len(cmd) == 2 and cmd[1] in (
            "--version",
            "-v",
            "-version",
            "-help",
            "--help",
        ):
            return subprocess.CompletedProcess(
                cmd, 0, stdout=f"{Path(cmd[0]).name} 9.9.9\n", stderr=""
            )
        if len(cmd) >= 2 and Path(cmd[0]).name == "docker" and cmd[1] == "info":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="linux|amd64|29.0.0\n", stderr=""
            )
        if len(cmd) >= 3 and cmd[1] == "image" and cmd[2] == "inspect":
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout="linux|amd64|sha256:deadbeef|mock/image@sha256:deadbeef\n",
                stderr="",
            )
        cwd = Path(kwargs.get("cwd", "."))
        return on_run(cmd, cwd)

    return ExecutionRuntime(which=_which, import_checker=_import, runner=_runner)


# ---------------------------------------------------------------------------
# 1. Registry & ExecutionRuntime tests
# ---------------------------------------------------------------------------


def test_registry_contains_all_21_adapters_and_probes_cleanly() -> None:
    reg = default_registry()
    expected = {
        "geometry_check",
        "robotics_sim",
        "workshop_dfm",
        "geometric_dfm",
        "feature_based_dfm",
        "fdm_dfm",
        "meshing",
        "modeling",
        "structural_analysis",
        "multiphysics",
        "cfd",
        "aerodynamics",
        "pcb_design",
        "pcb_dfm",
        "circuit_sim",
        "wiring_harness",
        "rf_network",
        "electromagnetics",
        "antenna_analysis",
        "materials",
        "standard_parts",
        "mdo",
    }
    assert set(reg.names()) == expected
    probed = reg.probe_all(backend="auto")
    assert len(probed) == 22
    for entry in probed:
        assert {
            "adapter",
            "domain",
            "available",
            "backend",
            "binary_or_package",
            "version",
            "docker_image",
            "install_hint",
        } <= set(entry)


def test_runtime_auto_native_docker_and_unavailable(tmp_path: Path) -> None:
    spec = ExecutionSpec(
        adapter="demo",
        domain="fea",
        native_binaries=("demo-bin",),
        docker_image="org/demo:1.0",
        install_hint="Install demo-bin or pull org/demo:1.0",
    )
    # 1. Native preferred in auto
    native_rt = _mock_runtime(
        binary_map={
            "demo-bin": "/usr/local/bin/demo-bin",
            "docker": "/usr/local/bin/docker",
        },
        on_run=lambda cmd, cwd: subprocess.CompletedProcess(
            cmd, 0, stdout="ok-native\n", stderr=""
        ),
    )
    avail = native_rt.probe(spec, backend="auto")
    assert avail.available and avail.backend == "native"
    out = native_rt.execute(spec, ["run"], run_dir=tmp_path / "r1", backend="auto")
    assert out.available and out.succeeded and out.backend == "native"
    assert out.tool_version and "9.9.9" in out.tool_version
    assert out.stdout_path and out.stdout_path.is_file()

    # 2. Docker fallback in auto when native absent
    docker_rt = _mock_runtime(
        binary_map={"docker": "/usr/local/bin/docker"},
        on_run=lambda cmd, cwd: subprocess.CompletedProcess(
            cmd, 0, stdout="ok-docker\n", stderr=""
        ),
    )
    avail_d = docker_rt.probe(spec, backend="auto")
    assert avail_d.available and avail_d.backend == "docker"
    out_d = docker_rt.execute(spec, ["run"], run_dir=tmp_path / "r2", backend="auto")
    assert out_d.available and out_d.succeeded and out_d.backend == "docker"
    assert out_d.docker_image == "org/demo:1.0"
    assert out_d.docker_digest == "mock/image@sha256:deadbeef"

    # 3. Native-only fails gracefully when native absent
    out_n = docker_rt.execute(spec, ["run"], run_dir=tmp_path / "r3", backend="native")
    assert not out_n.available and out_n.backend == "unavailable"
    assert out_n.install_hint == spec.install_hint

    # 4. Unavailable when neither native nor docker present
    unavail = _unavailable_runtime().execute(
        spec, ["run"], run_dir=tmp_path / "r4", backend="auto"
    )
    assert not unavail.available and unavail.backend == "unavailable"

    # 5. Deterministic staging hash
    _, h1 = native_rt.stage_files(tmp_path / "s1", {"b.txt": "2", "a.txt": "1"})
    _, h2 = native_rt.stage_files(tmp_path / "s2", {"a.txt": "1", "b.txt": "2"})
    assert h1 == h2


def test_runtime_docker_probe_fails_closed_on_daemon_image_arch_and_digest() -> None:
    spec = ExecutionSpec(
        adapter="demo_docker",
        domain="manufacturing",
        native_binaries=("missing-bin",),
        docker_image="ghcr.io/example/tool@sha256:aaaa1111",
        docker_platforms=("linux/amd64",),
    )

    # 1. Docker CLI exists, but daemon is not running
    rt_daemon_down = ExecutionRuntime(
        which=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
        import_checker=lambda _: (False, None),
        runner=lambda cmd, **kw: subprocess.CompletedProcess(
            cmd, 1, stdout="", stderr="Cannot connect to the Docker daemon"
        ),
    )
    av1 = rt_daemon_down.probe(spec, backend="auto")
    assert av1.available is False
    assert av1.backend == "unavailable"
    assert av1.unavailable_reason and "daemon" in av1.unavailable_reason.lower()

    # 2. Daemon running on linux/arm64, but image only supports linux/amd64
    def _runner_arm64(cmd: list[str], **kw: Any) -> subprocess.CompletedProcess[str]:
        if cmd[1] == "info":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="linux|aarch64|29.6.2\n", stderr=""
            )
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="No such image")

    rt_arm64 = ExecutionRuntime(
        which=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
        import_checker=lambda _: (False, None),
        runner=_runner_arm64,
    )
    av2 = rt_arm64.probe(spec, backend="docker")
    assert av2.available is False
    assert av2.backend == "unavailable"
    assert av2.unavailable_reason and "linux/amd64" in av2.unavailable_reason

    # 3. Daemon running on linux/amd64, but image is not pulled locally
    def _runner_no_image(cmd: list[str], **kw: Any) -> subprocess.CompletedProcess[str]:
        if cmd[1] == "info":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="linux|x86_64|29.6.2\n", stderr=""
            )
        return subprocess.CompletedProcess(
            cmd, 1, stdout="", stderr="Error: No such image"
        )

    rt_no_image = ExecutionRuntime(
        which=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
        import_checker=lambda _: (False, None),
        runner=_runner_no_image,
    )
    av3 = rt_no_image.probe(spec, backend="auto")
    assert av3.available is False
    assert av3.backend == "unavailable"
    assert av3.unavailable_reason and "not present locally" in av3.unavailable_reason

    # 4. Daemon running on linux/arm64, image exists locally but is linux/amd64 (arch mismatch)
    unconstrained = ExecutionSpec(
        adapter="demo_arch",
        domain="manufacturing",
        native_binaries=("missing-bin",),
        docker_image="org/tool:1.0",
    )

    def _runner_arch_mismatch(
        cmd: list[str], **kw: Any
    ) -> subprocess.CompletedProcess[str]:
        if cmd[1] == "info":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="linux|aarch64|29.6.2\n", stderr=""
            )
        if cmd[1] == "image" and cmd[2] == "inspect":
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout="linux|amd64|sha256:1234|org/tool@sha256:1234\n",
                stderr="",
            )
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Docker version 29.6.2\n", stderr=""
        )

    rt_arch = ExecutionRuntime(
        which=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
        import_checker=lambda _: (False, None),
        runner=_runner_arch_mismatch,
    )
    av4 = rt_arch.probe(unconstrained, backend="docker")
    assert av4.available is False
    assert av4.unavailable_reason and "platform" in av4.unavailable_reason.lower()

    # 5. Pinned digest mismatch fails closed
    def _runner_bad_digest(
        cmd: list[str], **kw: Any
    ) -> subprocess.CompletedProcess[str]:
        if cmd[1] == "info":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="linux|x86_64|29.6.2\n", stderr=""
            )
        if cmd[1] == "image" and cmd[2] == "inspect":
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout="linux|amd64|sha256:9999|ghcr.io/example/tool@sha256:bbbb2222\n",
                stderr="",
            )
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Docker version 29.6.2\n", stderr=""
        )

    rt_bad_digest = ExecutionRuntime(
        which=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
        import_checker=lambda _: (False, None),
        runner=_runner_bad_digest,
    )
    av5 = rt_bad_digest.probe(spec, backend="docker")
    assert av5.available is False
    assert av5.unavailable_reason and "digest" in av5.unavailable_reason.lower()

    # 6. Matching daemon, image, arch, and pinned digest succeeds
    def _runner_ok(cmd: list[str], **kw: Any) -> subprocess.CompletedProcess[str]:
        if cmd[1] == "info":
            return subprocess.CompletedProcess(
                cmd, 0, stdout="linux|x86_64|29.6.2\n", stderr=""
            )
        if cmd[1] == "image" and cmd[2] == "inspect":
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout="linux|amd64|sha256:9999|ghcr.io/example/tool@sha256:aaaa1111\n",
                stderr="",
            )
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Docker version 29.6.2\n", stderr=""
        )

    rt_ok = ExecutionRuntime(
        which=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
        import_checker=lambda _: (False, None),
        runner=_runner_ok,
    )
    av6 = rt_ok.probe(spec, backend="docker")
    assert av6.available is True
    assert av6.backend == "docker"
    assert av6.docker_digest == "ghcr.io/example/tool@sha256:aaaa1111"
    assert av6.docker_platform == "linux/amd64"


# ---------------------------------------------------------------------------
# 2. Meshing & Rendering adapters (gmsh, blender)
# ---------------------------------------------------------------------------


def test_gmsh_parser_mock_run_and_unavailable(tmp_path: Path) -> None:
    sample_msh = """$MeshFormat
2.2 0 8
$EndMeshFormat
$Nodes
4
1 0 0 0
2 1 0 0
3 0 1 0
4 0 0 1
$EndNodes
$Elements
1
1 4 2 0 1 1 2 3 4
$EndElements
"""
    stats = parse_msh_stats(sample_msh)
    assert stats["node_count"] == 4.0
    assert stats["element_count"] == 1.0
    assert 0.5 < stats["min_quality"] <= 1.0

    proj = _make_project(
        tmp_path,
        metadata={
            "meshing": {
                "input_file": "part.step",
                "mesh_size": {"value": 2, "unit": "mm"},
            }
        },
    )
    (proj / "part.step").write_text(
        "ISO-10303-21;\nEND-ISO-10303-21;\n", encoding="utf-8"
    )

    # Unavailable returns structured report without crashing
    res_unavail = MeshingAdapter(runtime=_unavailable_runtime()).run(
        _make_context(proj)
    )
    assert res_unavail.metadata["available"] is False
    assert res_unavail.metadata["backend"] == "unavailable"

    # Mocked native run
    def on_gmsh(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "mesh.msh").write_text(sample_msh, encoding="utf-8")
        return subprocess.CompletedProcess(
            cmd, 0, stdout="Info : Done meshing\n", stderr=""
        )

    rt = _mock_runtime(binary_map={"gmsh": "/usr/local/bin/gmsh"}, on_run=on_gmsh)
    res = MeshingAdapter(runtime=rt).run(_make_context(proj))
    assert res.metrics["node_count"].value == 4.0
    assert res.metrics["element_count"].value == 1.0
    assert res.metadata["backend"] == "native"



def test_blender_adapter_mock_and_unavailable(tmp_path: Path) -> None:
    proj = _make_project(
        tmp_path,
        metadata={
            "modeling": {"input_file": "model.gltf", "mode": "cutaway", "samples": 32}
        },
    )
    (proj / "model.gltf").write_text("{}", encoding="utf-8")

    assert (
        ModelingAdapter(runtime=_unavailable_runtime())
        .run(_make_context(proj))
        .metadata["available"]
        is False
    )

    def on_blender(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "render-cutaway.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        (cwd / "blender-summary.json").write_text(
            json.dumps(
                {
                    "resolution_x": 1280,
                    "resolution_y": 720,
                    "samples": 32,
                    "render_time_s": 1.25,
                    "output_bytes": 8,
                }
            ),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(cmd, 0, stdout="Saved render\n", stderr="")

    rt = _mock_runtime(
        binary_map={"blender": "/usr/local/bin/blender"}, on_run=on_blender
    )
    res = ModelingAdapter(runtime=rt).run(_make_context(proj))
    assert res.metrics["samples"].value == 32.0
    assert res.metrics["render_time"].unit == "s"
    assert any(a.role == "product-render" for a in res.artifacts)


# ---------------------------------------------------------------------------
# 3. FEA, Thermal, Vibration & CFD adapters (calculix, elmer, openfoam, su2)
# ---------------------------------------------------------------------------


def test_calculix_deck_parsers_and_mock_run(tmp_path: Path) -> None:
    inp = generate_calculix_inp(
        analysis_type="static",
        youngs_modulus_mpa=210000.0,
        poissons_ratio=0.3,
        density_tonne_mm3=7.85e-9,
        thermal_conductivity_w_mm_k=0.05,
        load_force_n=1000.0,
        ambient_temp_k=293.15,
        heat_flux_w_mm2=0.005,
        num_modes=5,
    )
    assert "*STATIC" in inp and "*CLOAD" in inp

    dat_sample = """
 displacements (vx,vy,vz) for set NALL and time  0.1000000E+01
        1  0.000000E+00  0.000000E+00  0.000000E+00
        2  0.000000E+00  0.000000E+00 -1.250000E+00

 stresses (elem, integ.pnt.,sxx,syy,szz,sxy,sxz,syz) for set EALL and time  0.1000000E+01
        1  1  1.000000E+02  0.000000E+00  0.000000E+00  0.000000E+00  0.000000E+00  0.000000E+00

     E I G E N V A L U E   O U T P U T
     1   3.947842E+04   1.986918E+02   3.162278E+01
     2   1.579137E+05   3.973835E+02   6.324555E+01

 temperatures for set NALL and time  0.1000000E+01
        1  2.931500E+02
        2  3.450000E+02
"""
    parsed = parse_calculix_dat(dat_sample)
    assert parsed["max_displacement_mm"] == pytest.approx(1.25)
    assert parsed["max_von_mises_mpa"] == pytest.approx(100.0)
    assert parsed["eigenfrequencies_hz"][0] == pytest.approx(31.62278)
    assert parsed["max_temperature_k"] == pytest.approx(345.0)

    frd_sample = """ -4  DISP        4    1
 -1         2  0.00000E+00  0.00000E+00 -2.00000E+00
 -3
"""
    assert parse_calculix_frd(frd_sample)["max_displacement_mm"] == pytest.approx(2.0)

    proj = _make_project(
        tmp_path,
        metadata={
            "structural_analysis": {
                "analysis_type": "static",
                "yield_strength": {"value": 250, "unit": "MPa"},
            }
        },
    )
    assert (
        StructuralAnalysisAdapter(runtime=_unavailable_runtime())
        .run(_make_context(proj))
        .metadata["available"]
        is False
    )

    def on_ccx(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "case.dat").write_text(dat_sample, encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="Job finished\n", stderr="")

    rt = _mock_runtime(binary_map={"ccx": "/usr/local/bin/ccx"}, on_run=on_ccx)
    res = StructuralAnalysisAdapter(runtime=rt).run(_make_context(proj))
    assert res.metrics["max_von_mises_stress"].value == pytest.approx(100.0)
    assert res.metrics["safety_factor"].value == pytest.approx(2.5)


def test_openfoam_adapter_case_parser_and_mock_run(tmp_path: Path) -> None:
    files = stage_openfoam_case(
        solver="simpleFoam",
        inlet_velocity_m_s=15.0,
        kinematic_viscosity_m2_s=1.5e-5,
        density_kg_m3=1.225,
        end_time=200,
        residual_target=1e-4,
    )
    assert "system/controlDict" in files and "0/U" in files
    log_sample = "Solving for p, Initial residual = 5.0e-5\nSIMPLE solution converged\n"
    parsed = parse_openfoam_log(log_sample)
    assert parsed["converged"] == 1.0
    assert parsed["final_residual"] == pytest.approx(5.0e-5)
    assert "drag_coefficient" not in parsed

    proj = _make_project(
        tmp_path,
        metadata={
            "cfd": {
                "solver": "simpleFoam",
                "inlet_velocity": {"value": 15, "unit": "m/s"},
            }
        },
    )
    assert (
        CfdAdapter(runtime=_unavailable_runtime())
        .run(_make_context(proj))
        .metadata["available"]
        is False
    )

    def on_foam(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        if Path(cmd[0]).name == "blockMesh":
            mesh = cwd / "constant" / "polyMesh"
            mesh.mkdir(parents=True, exist_ok=True)
            for name in ("points", "faces", "owner", "neighbour", "boundary"):
                (mesh / name).write_text("mock mesh\n", encoding="utf-8")
        else:
            for function, value in (("inletPressure", 0.2), ("outletPressure", 0.1)):
                output = (
                    cwd / "postProcessing" / function / "0" / "surfaceFieldValue.dat"
                )
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text(
                    f"# Time areaAverage(p)\n1 {value}\n", encoding="utf-8"
                )
        return subprocess.CompletedProcess(cmd, 0, stdout=log_sample, stderr="")

    rt = _mock_runtime(
        binary_map={
            "simpleFoam": "/usr/local/bin/simpleFoam",
            "blockMesh": "/usr/local/bin/blockMesh",
        },
        on_run=on_foam,
    )
    res = CfdAdapter(runtime=rt).run(_make_context(proj))
    assert res.metrics["pressure_drop"].value == pytest.approx(100.0)
    assert res.metrics["converged"].value == 1.0


# ---------------------------------------------------------------------------
# 4. Electronics, RF & Antennas adapters (kicad, spice, rf_network, openems, nec2)
# ---------------------------------------------------------------------------


def test_kicad_parsers_and_unavailable(tmp_path: Path) -> None:
    erc = parse_kicad_erc(
        {"sheets": [{"violations": [{"severity": "error"}, {"severity": "warning"}]}]}
    )
    assert erc == {"erc_violations": 2, "erc_errors": 1, "erc_warnings": 1}
    drc = parse_kicad_drc(
        {"violations": [{"severity": "warning"}], "unconnected_items": [{"id": 1}]}
    )
    assert drc == {
        "drc_violations": 1,
        "drc_errors": 0,
        "drc_warnings": 1,
        "unconnected_items": 1,
    }

    proj = _make_project(
        tmp_path, metadata={"pcb_design": {"schematic": "board.kicad_sch"}}
    )
    (proj / "board.kicad_sch").write_text("(kicad_sch)\n", encoding="utf-8")
    (proj / "sym-lib-table").write_text("(sym_lib_table)\n", encoding="utf-8")
    result = PcbDesignAdapter(runtime=_unavailable_runtime()).run(_make_context(proj))
    assert result.metadata["available"] is False
    assert (proj / "runs/test_run/stage/sym-lib-table").read_text(
        encoding="utf-8"
    ) == "(sym_lib_table)\n"


def test_kicad_structured_diagnostics_and_capping() -> None:
    erc_diag = extract_kicad_erc_diagnostics(
        {
            "sheets": [
                {
                    "path": "/power/",
                    "violations": [
                        {
                            "type": "pin_not_connected",
                            "severity": "error",
                            "description": "Pin not connected",
                            "items": [
                                {
                                    "description": "Pin 3 (SDA) [I2C_SDA] of U1",
                                    "pos": {"x": 127.0, "y": 88.9},
                                }
                            ],
                        },
                        {
                            "type": "label_dangling",
                            "severity": "warning",
                            "description": "Excluded warning",
                            "excluded": True,
                        },
                    ],
                }
            ]
        }
    )
    assert len(erc_diag) == 1
    assert erc_diag[0]["source"] == "erc"
    assert erc_diag[0]["sheet"] == "/power/"
    assert erc_diag[0]["items"][0]["net"] == "I2C_SDA"
    assert erc_diag[0]["items"][0]["pos_mm"] == {"x": 127.0, "y": 88.9}

    drc_diag = extract_kicad_drc_diagnostics(
        {
            "violations": [
                {
                    "type": "silk_over_copper",
                    "severity": "warning",
                    "description": "Silkscreen clipped",
                    "items": [{"description": "Reference R1 on F.SilkS"}],
                },
                {
                    "type": "clearance",
                    "severity": "error",
                    "description": "Clearance violation",
                    "items": [
                        {
                            "description": "Track [GND] on F.Cu, length 4.2 mm",
                            "pos": {"x": 45.2, "y": 12.8},
                        }
                    ],
                },
            ],
            "unconnected_items": [
                {
                    "type": "unconnected_items",
                    "severity": "error",
                    "description": "Missing connection",
                    "items": [
                        {"description": "Pad 1 [3V3] of C2 on F.Cu", "pos": {"x": 10.0, "y": 20.0}}
                    ],
                }
            ],
        }
    )
    summary = summarize_kicad_diagnostics([*erc_diag, *drc_diag], max_items=2)
    assert summary["diagnostics_total"] == 4
    assert summary["diagnostics_truncated"] is True
    assert len(summary["diagnostics"]) == 2
    # Errors are sorted before warnings
    assert all(d["severity"] == "error" for d in summary["diagnostics"])
    assert summary["diagnostics_by_type"] == {
        "clearance": 1,
        "pin_not_connected": 1,
        "unconnected_items": 1,
        "silk_over_copper": 1,
    }
    clearance = next(d for d in drc_diag if d["type"] == "clearance")
    assert clearance["items"][0]["net"] == "GND"
    assert clearance["items"][0]["layer"] == "F.Cu"


@pytest.mark.skipif(
    shutil.which("kicad-cli") is None, reason="local kicad-cli not installed"
)
@pytest.mark.parity
def test_kicad_real_native_end_to_end(tmp_path: Path) -> None:
    """Real integration test against local kicad-cli with minimal valid KiCad 8/9/10 fixtures."""
    minimal_sch = """(kicad_sch
  (version 20231120)
  (generator "eng-bench-test")
  (generator_version "8.0")
  (uuid "11111111-1111-4111-8111-111111111111")
  (paper "A4")
  (lib_symbols)
  (sheet_instances
    (path "/" (page "1"))
  )
)
"""
    minimal_pcb = """(kicad_pcb
  (version 20240108)
  (generator "eng-bench-test")
  (generator_version "8.0")
  (general (thickness 1.6))
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup (pad_to_mask_clearance 0))
  (net 0 "")
  (gr_rect
    (start 0 0)
    (end 30 20)
    (stroke (width 0.15) (type solid))
    (fill none)
    (layer "Edge.Cuts")
    (uuid "22222222-2222-4222-8222-222222222222")
  )
)
"""
    proj = _make_project(
        tmp_path,
        metadata={
            "pcb_design": {
                "schematic": "board.kicad_sch",
                "pcb": "board.kicad_pcb",
                "tasks": ["erc", "drc", "gerbers", "drill", "bom", "pos", "svg"],
            }
        },
        requirements=[
            {
                "id": "REQ-ERC",
                "description": "Zero ERC errors",
                "category": "safety",
                "metric": "erc_errors",
                "adapter": "pcb_design",
                "operator": "==",
                "target": {"value": 0, "unit": "count"},
            },
            {
                "id": "REQ-DRC",
                "description": "Zero DRC errors",
                "category": "manufacturing",
                "metric": "drc_errors",
                "adapter": "pcb_design",
                "operator": "==",
                "target": {"value": 0, "unit": "count"},
            },
        ],
    )
    (proj / "board.kicad_sch").write_text(minimal_sch, encoding="utf-8")
    (proj / "board.kicad_pcb").write_text(minimal_pcb, encoding="utf-8")

    svc = EngineeringService(proj)
    result = svc.run("pcb_design", backend="native")
    assert result["status"] == "succeeded"
    assert result["backend"] == "native"
    assert result["verification_status"] == "pass"
    assert result["metrics"]["erc_errors"]["value"] == 0.0
    assert result["metrics"]["drc_errors"]["value"] == 0.0
    assert result["metrics"]["gerber_file_count"]["value"] >= 1.0
    roles = {a["role"] for a in result["artifacts"]}
    assert {
        "solver-report",
        "kicad-erc",
        "kicad-drc",
        "kicad-gerber",
        "kicad-bom",
        "kicad-pos",
        "kicad-svg",
    } <= roles


def test_spice_adapter_netlist_parser_and_mock_run(tmp_path: Path) -> None:
    netlist = build_spice_netlist(
        base_netlist="* RC low-pass\nR1 in out {r_val}\nC1 out 0 {c_val}\n.end\n",
        circuit_params={
            "r_val": {"value": 1.0, "unit": "kohm"},
            "c_val": {"value": 100.0, "unit": "nF"},
        },
    )
    assert ".param r_val=1000" in netlist
    meas = parse_spice_measurements(
        "f3db = 1.5915e+03\ndc_gain = -0.02\nphase_margin = 72.5\n"
    )
    assert meas["f3db"] == pytest.approx(1591.5)

    proj = _make_project(
        tmp_path,
        metadata={"circuit_sim": {"netlist_content": netlist, "analysis": "ac"}},
    )
    assert (
        CircuitSimAdapter(runtime=_unavailable_runtime())
        .run(_make_context(proj))
        .metadata["available"]
        is False
    )

    rt = _mock_runtime(
        binary_map={"ngspice": "/usr/local/bin/ngspice"},
        on_run=lambda cmd, cwd: subprocess.CompletedProcess(
            cmd, 0, stdout="f3db = 1591.5\ndc_gain = -0.02\n", stderr=""
        ),
    )
    res = CircuitSimAdapter(runtime=rt).run(_make_context(proj))
    assert res.metrics["f3db"].unit == "Hz"
    assert res.metrics["dc_gain"].unit == "dB"


def test_rf_network_real_native_end_to_end(tmp_path: Path) -> None:
    """Real native end-to-end test for Touchstone S-parameters, Friis link budget, and receiver cascade."""
    s2p = """! Sample 2.45 GHz BPF
# GHz S DB R 50
2.40 -12.0 0 -1.2 -10 -1.2 -10 -12.0 0
2.45 -22.0 0 -0.8 -15 -0.8 -15 -22.0 0
2.50 -14.0 0 -1.1 -20 -1.1 -20 -14.0 0
"""
    proj = _make_project(
        tmp_path,
        metadata={
            "rf_network": {
                "touchstone": "filter.s2p",
                "target_frequency": {"value": 2.45, "unit": "GHz"},
                "link_budget": {
                    "tx_power": {"value": 20, "unit": "dBm"},
                    "tx_gain": {"value": 3, "unit": "dBi"},
                    "rx_gain": {"value": 3, "unit": "dBi"},
                    "frequency": {"value": 2.45, "unit": "GHz"},
                    "distance": {"value": 100, "unit": "m"},
                    "rx_sensitivity": {"value": -95, "unit": "dBm"},
                },
                "cascade": {
                    "bandwidth": {"value": 1, "unit": "MHz"},
                    "required_snr": {"value": 10, "unit": "dB"},
                    "stages": [
                        {
                            "name": "LNA",
                            "gain": {"value": 18, "unit": "dB"},
                            "noise_figure": {"value": 1.2, "unit": "dB"},
                            "iip3": {"value": -5, "unit": "dBm"},
                        },
                        {
                            "name": "Mixer",
                            "gain": {"value": -6, "unit": "dB"},
                            "noise_figure": {"value": 7.0, "unit": "dB"},
                            "iip3": {"value": 15, "unit": "dBm"},
                        },
                    ],
                },
            }
        },
        requirements=[
            {
                "id": "REQ-S11",
                "description": "Return loss better than -15 dB at 2.45 GHz",
                "category": "performance",
                "metric": "s11_at_center",
                "adapter": "rf_network",
                "operator": "<=",
                "target": {"value": -15.0, "unit": "dB"},
            },
            {
                "id": "REQ-MARGIN",
                "description": "Link margin at least 20 dB",
                "category": "performance",
                "metric": "link_margin",
                "adapter": "rf_network",
                "operator": ">=",
                "target": {"value": 20.0, "unit": "dB"},
            },
        ],
    )
    (proj / "filter.s2p").write_text(s2p, encoding="utf-8")

    svc = EngineeringService(proj)
    res = svc.run("rf_network")
    assert res["status"] == "succeeded"
    assert res["backend"] == "native"
    assert res["verification_status"] == "pass"
    assert res["metrics"]["s11_at_center"]["value"] == pytest.approx(-22.0, abs=1e-2)
    assert res["metrics"]["s21_insertion_loss_at_center"]["value"] == pytest.approx(
        -0.8, abs=1e-2
    )
    assert res["metrics"]["matched_bandwidth"]["value"] == pytest.approx(
        100.0, abs=1e-2
    )
    assert res["metrics"]["free_space_path_loss"]["value"] == pytest.approx(
        80.23, abs=0.2
    )
    assert res["metrics"]["cascade_gain"]["value"] == pytest.approx(12.0, abs=1e-2)
    assert res["metrics"]["cascade_noise_figure"]["value"] < 2.0


def test_openems_adapter_requires_project_script_and_dedicated_python(
    tmp_path: Path,
) -> None:
    missing = _make_project(tmp_path / "missing", metadata={"electromagnetics": {}})
    with pytest.raises(AdapterError, match="no placeholder metrics"):
        ElectromagneticsAdapter(runtime=_unavailable_runtime()).run(
            _make_context(missing)
        )

    proj = _make_project(
        tmp_path / "case",
        metadata={"electromagnetics": {"script": "sim.py"}},
    )
    (proj / "sim.py").write_text(
        "# Project-owned FDTD simulation and post-processing\n", encoding="utf-8"
    )
    assert (
        ElectromagneticsAdapter(runtime=_unavailable_runtime())
        .run(_make_context(proj))
        .metadata["available"]
        is False
    )

    def on_ems(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        if len(cmd) >= 3 and cmd[1] == "-c":
            assert "from CSXCAD import ContinuousStructure" in cmd[2]
            assert "from openEMS import openEMS" in cmd[2]
            return subprocess.CompletedProcess(
                cmd, 0, stdout="openEMS==0.37.0\nCSXCAD==0.8.0\n", stderr=""
            )
        (cwd / "openems-summary.json").write_text(
            json.dumps(
                {
                    "s11_min_db": -18.5,
                    "resonant_frequency_ghz": 2.44,
                    "vswr_min": 1.27,
                    "peak_gain_dbi": 6.2,
                }
            ),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(cmd, 0, stdout="FDTD done\n", stderr="")

    # No verified Docker image is configured; Docker-only execution must fail closed.
    docker_only = _mock_runtime(
        binary_map={"docker": "/usr/local/bin/docker"}, on_run=on_ems
    )
    unavailable = ElectromagneticsAdapter(runtime=docker_only).run(_make_context(proj))
    assert unavailable.metadata["available"] is False
    assert unavailable.metadata["backend"] == "unavailable"

    rt = _mock_runtime(
        binary_map={"openems-python": "/mock/openems-python"}, on_run=on_ems
    )
    res = ElectromagneticsAdapter(runtime=rt).run(_make_context(proj))
    assert res.metadata["backend"] == "native"
    assert res.command[0] == "/mock/openems-python"
    assert res.metrics["s11_min"].value == pytest.approx(-18.5)
    assert res.metrics["peak_gain"].unit == "dBi"
    assert {artifact.role for artifact in res.artifacts} == {
        "solver-report",
        "solver-summary",
    }


def test_nec2_adapter_deck_parser_mock_and_unavailable(tmp_path: Path) -> None:
    deck = generate_nec2_deck(
        antenna_type="yagi",
        frequency_mhz=146.0,
        wire_radius_m=0.001,
        length_m=None,
        segments=15,
    )
    assert "GW 1" in deck and "GW 3" in deck

    nec_out = """
                         - - - ANTENNA INPUT PARAMETERS - - -
   TAG   SEG       VOLTAGE (VOLTS)         CURRENT (AMPS)         IMPEDANCE (OHMS)
   NO.   NO.     REAL      IMAGINARY     REAL      IMAGINARY     REAL      IMAGINARY
     1    11  1.0000E+00  0.0000E+00  1.3600E-02 -5.0000E-04  7.3100E+01  2.6900E+00

                         - - - RADIATION PATTERNS - - -
    THETA     PHI       VERT.     HORIZ.     TOTAL
    90.00     0.00      2.15     -99.99      2.15
    90.00    90.00      7.80     -99.99      7.80
"""
    parsed = parse_nec2_output(nec_out)
    assert parsed["input_impedance_real_ohm"] == pytest.approx(73.1)
    assert parsed["peak_gain_dbi"] == pytest.approx(7.80)
    assert 1.4 < parsed["vswr"] < 1.6

    proj = _make_project(
        tmp_path,
        metadata={
            "antenna_analysis": {
                "antenna_type": "dipole",
                "frequency": {"value": 146, "unit": "MHz"},
            }
        },
    )
    assert (
        AntennaAnalysisAdapter(runtime=_unavailable_runtime())
        .run(_make_context(proj))
        .metadata["available"]
        is False
    )

    def on_nec(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "antenna.out").write_text(nec_out, encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="nec2c ok\n", stderr="")

    rt = _mock_runtime(binary_map={"nec2c": "/usr/local/bin/nec2c"}, on_run=on_nec)
    res = AntennaAnalysisAdapter(runtime=rt).run(_make_context(proj))
    assert res.metrics["peak_gain"].value == pytest.approx(7.8)
    assert res.metrics["input_impedance_real"].unit == "ohm"
    assert res.metrics["input_impedance_imag"].unit == "ohm"


# ---------------------------------------------------------------------------
# 5. Multidisciplinary Optimization & Trade Studies (mdo)
# ---------------------------------------------------------------------------


def test_mdo_real_native_parametric_and_adapter_backed(tmp_path: Path) -> None:
    """Real native end-to-end MDO: Pareto + Sobol sensitivity AND adapter-backed MDO over rf_network."""
    assert safe_eval_expr("2 * x + sqrt(y)", {"x": 3.0, "y": 16.0}) == pytest.approx(
        10.0
    )
    pts = latin_hypercube(8, [(0.0, 1.0), (10.0, 20.0)], seed=7)
    assert len(pts) == 8

    # Parametric MDO with Sobol sensitivity and Pareto front
    proj = _make_project(
        tmp_path / "parametric",
        metadata={
            "mdo": {
                "method": "sobol",
                "samples": 24,
                "seed": 42,
                "evaluator": "parametric",
                "variables": [
                    {"name": "thickness", "lower": 1.0, "upper": 5.0, "unit": "mm"},
                    {"name": "width", "lower": 10.0, "upper": 30.0, "unit": "mm"},
                ],
                "expressions": {
                    "mass": "thickness * width * 0.0027",
                    "stiffness": "width * thickness ** 3",
                },
                "objectives": [
                    {
                        "name": "mass",
                        "metric": "mass",
                        "direction": "minimize",
                        "unit": "kg",
                    },
                    {
                        "name": "stiffness",
                        "metric": "stiffness",
                        "direction": "maximize",
                        "unit": "dimensionless",
                    },
                ],
                "constraints": [
                    {
                        "metric": "mass",
                        "operator": "<=",
                        "target": {"value": 0.35, "unit": "kg"},
                    },
                ],
            }
        },
        requirements=[
            {
                "id": "REQ-PARETO",
                "description": "At least 3 Pareto-optimal trade designs found",
                "category": "performance",
                "metric": "pareto_front_size",
                "adapter": "mdo",
                "operator": ">=",
                "target": {"value": 3, "unit": "count"},
            }
        ],
    )
    svc = EngineeringService(proj)
    res = svc.run("mdo")
    assert res["status"] == "succeeded"
    assert res["backend"] == "native"
    assert res["verification_status"] == "pass"
    assert res["metrics"]["pareto_front_size"]["value"] >= 3.0
    assert "sobol_st_thickness" in res["metrics"]
    assert any(a["role"] == "mdo-pareto-front" for a in res["artifacts"])

    # Adapter-backed MDO over rf_network link budget (trade tx_power vs link_margin)
    proj_rf = _make_project(
        tmp_path / "rf_trade",
        metadata={
            "mdo": {
                "method": "pareto",
                "samples": 8,
                "seed": 11,
                "evaluator": "adapter",
                "target_adapter": "rf_network",
                "variables": [
                    {"name": "tx_power", "lower": 10.0, "upper": 25.0, "unit": "dBm"},
                    {"name": "distance", "lower": 50.0, "upper": 200.0, "unit": "m"},
                ],
                "parameter_mapping": {
                    "tx_power": "link_budget.tx_power",
                    "distance": "link_budget.distance",
                },
                "adapter_parameters": {
                    "link_budget": {
                        "tx_gain": {"value": 2, "unit": "dBi"},
                        "rx_gain": {"value": 2, "unit": "dBi"},
                        "frequency": {"value": 2.45, "unit": "GHz"},
                        "rx_sensitivity": {"value": -90, "unit": "dBm"},
                    }
                },
                "objectives": [
                    {
                        "name": "eirp",
                        "metric": "eirp",
                        "direction": "minimize",
                        "unit": "dBm",
                    },
                    {
                        "name": "link_margin",
                        "metric": "link_margin",
                        "direction": "maximize",
                        "unit": "dB",
                    },
                ],
            }
        },
    )
    res_rf = EngineeringService(proj_rf).run("mdo")
    assert res_rf["status"] == "succeeded"
    assert res_rf["metrics"]["pareto_front_size"]["value"] >= 1.0
    assert "best_link_margin" in res_rf["metrics"]


def test_mdo_failures_preserve_nested_adapter_provenance(tmp_path: Path) -> None:
    class TargetAdapter:
        name = "meshing"
        version = "0.1.0"
        domain = "meshing"
        requires_build = False

        def __init__(self, error: Exception | None = None) -> None:
            self.error = error

        def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
            return AdapterAvailability(
                adapter=self.name,
                domain=self.domain,
                available=True,
                backend="native",
                binary_or_package="mock-meshing",
                version=self.version,
            )

        def run(self, context: AdapterContext) -> AdapterResult:
            if self.error is not None:
                raise self.error
            return AdapterResult(
                metrics={"quality": Quantity(value=1.0, unit="dimensionless")},
                metadata={
                    "engine": "rust",
                    "capability": "voxel_mesh",
                    "case_sha256": "child-case",
                },
                command=["fake-rust"],
            )

    for mode in ("child", "objective"):
        objectives = [
            {
                "name": "quality",
                "metric": "quality",
                "direction": "maximize",
                "unit": "dimensionless",
            }
        ]
        if mode == "objective":
            objectives.append(
                {
                    "name": "missing",
                    "metric": "missing",
                    "direction": "minimize",
                    "unit": "dimensionless",
                }
            )
        proj = _make_project(
            tmp_path / mode,
            metadata={
                "mdo": {
                    "method": "pareto",
                    "samples": 4,
                    "evaluator": "adapter",
                    "target_adapter": "meshing",
                    "variables": [
                        {
                            "name": "x",
                            "lower": 0.0,
                            "upper": 1.0,
                            "unit": "dimensionless",
                        }
                    ],
                    "parameter_mapping": {"x": "x"},
                    "adapter_parameters": {
                        "engine": "rust",
                        "rust_capability": "voxel_mesh",
                    },
                    "objectives": objectives,
                }
            },
        )
        registry = AdapterRegistry()
        registry.register(
            TargetAdapter(AdapterError("Rust disabled") if mode == "child" else None)
        )
        registry.register(
            MDOAdapter(registry_factory=lambda registry=registry: registry)
        )
        service = EngineeringService(proj, registry=registry)
        with pytest.raises(AdapterError if mode == "child" else KeyError):
            service.run("mdo")

        run_path = next((proj / "runs").glob("*/run.json"))
        record = json.loads(run_path.read_text(encoding="utf-8"))
        assert record["status"] == "failed"
        nested = record["metadata"]["nested_results"]
        assert len(nested) == 1
        child = nested[0]
        assert child["adapter"] == "meshing"
        assert child["metadata"]["engine"] == "rust"
        assert child["metadata"]["capability"] == "voxel_mesh"
        if mode == "child":
            assert child["metadata"]["attempt_status"] == "failed"
            assert "Rust disabled" in child["metadata"]["error"]
        else:
            assert child["command"] == ["fake-rust"]
            assert child["metadata"]["case_sha256"] == "child-case"


def test_mdo_repeated_evaluations_use_unique_deterministic_directories(
    tmp_path: Path,
) -> None:
    class TargetAdapter:
        name = "meshing"
        version = "0.1.0"
        domain = "meshing"
        requires_build = False

        def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
            return AdapterAvailability(
                adapter=self.name,
                domain=self.domain,
                available=True,
                backend="native",
                binary_or_package="mock-meshing",
                version=self.version,
            )

        def run(self, context: AdapterContext) -> AdapterResult:
            value = float(context.parameters["x"]["value"])
            return AdapterResult(
                metrics={"quality": Quantity(value=value, unit="dimensionless")},
                command=["fake-downstream"],
            )

    proj = _make_project(
        tmp_path,
        metadata={
            "mdo": {
                "method": "sobol",
                "samples": 4,
                "seed": 7,
                "evaluator": "adapter",
                "target_adapter": "meshing",
                "variables": [
                    {
                        "name": "x",
                        "lower": 0.0,
                        "upper": 1.0,
                        "unit": "dimensionless",
                    }
                ],
                "parameter_mapping": {"x": "x"},
                "objectives": [
                    {
                        "name": "quality",
                        "metric": "quality",
                        "direction": "maximize",
                        "unit": "dimensionless",
                    }
                ],
            }
        },
    )
    registry = AdapterRegistry()
    registry.register(TargetAdapter())
    registry.register(MDOAdapter(registry_factory=lambda: registry))
    service = EngineeringService(proj, registry=registry)

    directory_names = []
    for _ in range(2):
        result = service.run("mdo")
        nested = result["metadata"]["nested_results"]
        assert len(nested) > 4
        run_dirs = [child["run_dir"] for child in nested]
        assert len(set(run_dirs)) == len(run_dirs)
        directory_names.append([Path(path).name for path in run_dirs])
    assert directory_names[0] == directory_names[1]


def test_blender_adapter_requires_summary_and_nonempty_png(tmp_path: Path) -> None:
    from eng_core.adapters.blender_adapter import ModelingAdapter

    proj = _make_project(tmp_path / "blender_proj")
    (proj / "model.glb").write_bytes(b"glTF-mock")
    seen_cmds: list[list[str]] = []

    def on_run_no_summary(
        cmd: list[str], cwd: Path
    ) -> subprocess.CompletedProcess[str]:
        seen_cmds.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

    rt_no_summary = _mock_runtime(
        binary_map={"blender": "/mock/blender"},
        on_run=on_run_no_summary,
    )
    ctx = _make_context(proj, parameters={"input_file": "model.glb"})
    with pytest.raises(AdapterError, match="blender-summary.json"):
        ModelingAdapter(runtime=rt_no_summary).run(ctx)
    assert "--python-exit-code" in seen_cmds[0]
    assert "1" in seen_cmds[0]

    def on_run_empty_png(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        (cwd / "blender-summary.json").write_text(
            json.dumps({"rendered_files": ["render.png"]}), encoding="utf-8"
        )
        (cwd / "render.png").write_bytes(b"")
        return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

    rt_empty_png = _mock_runtime(
        binary_map={"blender": "/mock/blender"},
        on_run=on_run_empty_png,
    )
    ctx2 = _make_context(proj, parameters={"input_file": "model.glb"})
    with pytest.raises(AdapterError, match="non-empty rendered PNG"):
        ModelingAdapter(runtime=rt_empty_png).run(ctx2)


def test_kicad_adapter_validates_prerequisites_and_requires_reports(
    tmp_path: Path,
) -> None:
    from eng_core.adapters.kicad_adapter import PcbDesignAdapter

    proj = _make_project(tmp_path / "kicad_proj")
    (proj / "board.kicad_sch").write_text("(kicad_sch)", encoding="utf-8")
    (proj / "board.kicad_pcb").write_text("(kicad_pcb)", encoding="utf-8")

    # Requesting PCB task without pcb file fails before running
    ctx_no_pcb = _make_context(
        proj,
        parameters={"schematic": "board.kicad_sch", "tasks": ["drc"]},
    )
    with pytest.raises(AdapterError, match="require a PCB file"):
        PcbDesignAdapter(runtime=_unavailable_runtime()).run(ctx_no_pcb)

    # Requesting schematic task without schematic file fails before running
    ctx_no_sch = _make_context(
        proj,
        parameters={"pcb": "board.kicad_pcb", "tasks": ["erc"]},
    )
    with pytest.raises(AdapterError, match="require a schematic file"):
        PcbDesignAdapter(runtime=_unavailable_runtime()).run(ctx_no_sch)

    # Missing erc.json after kicad-cli returns 0 raises AdapterError
    rt_no_erc = _mock_runtime(
        binary_map={"kicad-cli": "/mock/kicad-cli"},
        on_run=lambda cmd, cwd: subprocess.CompletedProcess(
            cmd, 0, stdout="", stderr=""
        ),
    )
    ctx_missing_erc = _make_context(
        proj,
        parameters={"schematic": "board.kicad_sch", "tasks": ["erc"]},
    )
    with pytest.raises(AdapterError, match="erc.json"):
        PcbDesignAdapter(runtime=rt_no_erc).run(ctx_missing_erc)


def test_rf_network_cascade_input_validation() -> None:
    from eng_core.adapters.rf_network_adapter import compute_receiver_cascade

    with pytest.raises(AdapterError, match="bandwidth"):
        compute_receiver_cascade(
            {
                "bandwidth": {"value": 0.0, "unit": "Hz"},
                "stages": [{"gain": {"value": 10, "unit": "dB"}}],
            }
        )
    with pytest.raises(AdapterError, match="temperature"):
        compute_receiver_cascade(
            {
                "temperature": {"value": -5.0, "unit": "K"},
                "stages": [{"gain": {"value": 10, "unit": "dB"}}],
            }
        )
    with pytest.raises(AdapterError, match=r"stage\[0\] must be an object"):
        compute_receiver_cascade({"stages": ["not-a-dict"]})


def test_workshop_materials_and_standard_parts_error_messages(tmp_path: Path) -> None:
    from eng_core.adapters.materials_adapter import MaterialsAdapter
    from eng_core.adapters.standard_parts_adapter import StandardPartsAdapter
    from eng_core.adapters.workshop_dfm import WorkshopDfmAdapter

    proj = _make_project(tmp_path / "err_proj")

    # workshop_dfm missing workshop_path includes hint
    with pytest.raises(AdapterError, match="parameters.workshop_path"):
        WorkshopDfmAdapter().run(_make_context(proj))

    # workshop_dfm invalid workshop formats concise path: message
    bad_ws = tmp_path / "bad_workshop.yaml"
    bad_ws.write_text("schema_version: 999\n", encoding="utf-8")
    with pytest.raises(AdapterError, match="Workshop validation failed:") as exc_ws:
        WorkshopDfmAdapter().run(
            _make_context(proj, parameters={"workshop_path": str(bad_ws)})
        )
    assert '"issues"' not in str(exc_ws.value)

    # standard_parts lists valid formats and validates limit
    with pytest.raises(AdapterError, match="step, iges, stl, obj, gltf, glb, zip"):
        StandardPartsAdapter().run(
            _make_context(
                proj,
                parameters={"action": "search", "query": "bolt", "format": "dwg"},
            )
        )
    with pytest.raises(AdapterError, match="positive integer"):
        StandardPartsAdapter().run(
            _make_context(
                proj,
                parameters={"action": "search", "query": "bolt", "limit": 0},
            )
        )

    # materials suggests close matches for typos
    mat_proj = _make_project(tmp_path / "mat_err_proj")
    spine_path = mat_proj / "spine.yaml"
    raw = yaml.safe_load(spine_path.read_text(encoding="utf-8"))
    raw["root"]["parameters"] = {"material": "al_6061_t6_typo"}
    spine_path.write_text(yaml.safe_dump(raw), encoding="utf-8")
    mat_res = MaterialsAdapter().run(_make_context(mat_proj))
    mat_errors = mat_res.metadata.get("errors", [])
    assert mat_errors and "Did you mean:" in mat_errors[0]["message"]
    assert "al_6061_t6" in mat_errors[0]["message"]
