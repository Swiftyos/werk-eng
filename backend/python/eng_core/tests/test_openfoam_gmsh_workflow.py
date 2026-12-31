"""Real SolidCraft -> Gmsh -> OpenFOAM artifact-handoff smoke regression."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any, cast

import pytest
import yaml
from eng_core.adapters.openfoam_adapter import (
    OPENFOAM_DOCKER_IMAGE,
    parse_openfoam_boundary_patches,
    stage_openfoam_case,
)
from eng_core.service import EngineeringService

BUILD_SCRIPT = """from typing import Any, Protocol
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
        body_name="fluid_duct",
    )
"""


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _read_json(path: Path) -> dict[str, Any]:
    return cast(dict[str, Any], json.loads(path.read_text(encoding="utf-8")))


def _require_real_dependencies() -> None:
    if importlib.util.find_spec("solidcraft") is None:
        pytest.skip("real SolidCraft is not installed")
    if shutil.which("gmsh") is None and importlib.util.find_spec("gmsh") is None:
        pytest.skip("real Gmsh is not installed")
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Docker is required for the pinned OpenFOAM converter path")
    try:
        inspected = subprocess.run(
            [docker, "image", "inspect", OPENFOAM_DOCKER_IMAGE],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        pytest.skip("the pinned local OpenFOAM Docker image is unavailable")
    if inspected.returncode != 0:
        pytest.skip("the exact pinned local OpenFOAM Docker image is unavailable")


def _write_case(project: Path) -> None:
    files = stage_openfoam_case(
        solver="simpleFoam",
        inlet_velocity_m_s=0.001,
        kinematic_viscosity_m2_s=1.0,
        density_kg_m3=1.225,
        end_time=2,
        residual_target=1e-4,
        channel_height_m=0.02,
        channel_length_m=0.1,
        mesh_x=10,
        mesh_y=2,
    )
    for relative, text in files.items():
        path = project / "case" / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    for relative in ("0/U", "0/p"):
        path = project / "case" / relative
        path.write_text(
            "\n".join(
                line
                for line in path.read_text(encoding="utf-8").splitlines()
                if "frontAndBack" not in line
            )
            + "\n",
            encoding="utf-8",
        )


def _msh2_physical_element_counts(mesh_path: Path) -> dict[str, int]:
    """Independently read MSH2 physical tags rather than trusting group names."""
    lines = mesh_path.read_text(encoding="utf-8").splitlines()
    assert lines[:2] == ["$MeshFormat", "2.2 0 8"]
    physical_tags: dict[str, int] = {}
    tagged_counts: dict[int, int] = {}
    index = 0
    while index < len(lines):
        section = lines[index].strip()
        if section == "$PhysicalNames":
            count = int(lines[index + 1])
            for row in lines[index + 2 : index + 2 + count]:
                fields = row.split(maxsplit=2)
                physical_tags[fields[2].strip('"')] = int(fields[1])
            index += count + 2
            continue
        if section == "$Elements":
            count = int(lines[index + 1])
            for row in lines[index + 2 : index + 2 + count]:
                fields = row.split()
                tag_count = int(fields[2])
                tags = [int(value) for value in fields[3 : 3 + tag_count]]
                if tags:
                    tagged_counts[tags[0]] = tagged_counts.get(tags[0], 0) + 1
            index += count + 2
            continue
        index += 1
    return {name: tagged_counts.get(tag, 0) for name, tag in physical_tags.items()}


@pytest.mark.slow
def test_real_solidcraft_gmsh_openfoam_artifact_smoke(tmp_path: Path) -> None:
    """Verify real conversion/execution/lineage, not convergence or physics."""
    _require_real_dependencies()
    project = tmp_path / "project"
    (project / "scripts").mkdir(parents=True)
    (project / "scripts" / "build.py").write_text(BUILD_SCRIPT, encoding="utf-8")
    spine = {
        "schema_version": 1,
        "project": {"name": "openfoam-duct-smoke", "default_length_unit": "mm"},
        "root": {
            "id": "duct",
            "kind": "part",
            "source": {
                "script": "scripts/build.py",
                "entrypoint": "build",
                "length_unit": "mm",
                "timeout_seconds": 120,
            },
            "parameters": {
                "length": {"value": 100, "unit": "mm"},
                "width": {"value": 20, "unit": "mm"},
                "height": {"value": 20, "unit": "mm"},
            },
        },
        "metadata": {
            "meshing": {
                "mesh_size": {"value": 10, "unit": "mm"},
                "min_mesh_size": {"value": 5, "unit": "mm"},
                "max_mesh_size": {"value": 10, "unit": "mm"},
                "element_order": 1,
                "output_formats": ["msh"],
                "physical_groups": {
                    "fluid": {"dimension": 3, "entities": [1]},
                    "inlet": {"dimension": 2, "entities": [3]},
                    "outlet": {"dimension": 2, "entities": [5]},
                    "walls": {"dimension": 2, "entities": [1, 2, 4, 6]},
                },
                "timeout_seconds": 180,
            }
        },
    }
    (project / "spine.yaml").write_text(
        yaml.safe_dump(spine, sort_keys=False), encoding="utf-8"
    )
    _write_case(project)

    service = EngineeringService(project)
    build = service.build()
    assert build["status"] == "succeeded"
    build_id = build["run_id"]
    step = next(
        artifact for artifact in build["artifacts"] if artifact["role"] == "step-ap242"
    )

    mesh = service.run(
        "meshing", parameters={"build_run_id": build_id, "backend": "native"}
    )
    assert mesh["status"] == "succeeded"
    mesh_id = mesh["run_id"]
    mesh_output = next(
        artifact for artifact in mesh["artifacts"] if artifact["role"] == "mesh-msh"
    )
    mesh_path = project / mesh_output["path"]
    assert _sha256(mesh_path) == mesh_output["sha256"]
    physical_counts = _msh2_physical_element_counts(mesh_path)
    assert set(physical_counts) == {"fluid", "inlet", "outlet", "walls"}
    assert all(count > 0 for count in physical_counts.values()), physical_counts

    source_runs = mesh["metadata"]["source_runs"]
    assert len(source_runs) == 1
    assert source_runs[0]["run_id"] == build_id
    assert source_runs[0]["adapter"] == "cad_build"
    assert source_runs[0]["artifact"]["path"] == step["path"]
    assert source_runs[0]["artifact"]["sha256"] == step["sha256"]
    saved_mesh = _read_json(project / "runs" / mesh_id / "run.json")
    assert saved_mesh["metadata"]["length_unit"] == "mm"
    assert any(
        item["role"] == "step-ap242"
        and item["path"] == step["path"]
        and item["sha256"] == step["sha256"]
        for item in saved_mesh["inputs"]
    )

    cfd = service.run(
        "cfd",
        parameters={
            "backend": "docker",
            "case_dir": "case",
            "mesh_artifact": {
                "run_id": mesh_id,
                "sha256": mesh_output["sha256"],
            },
            "mesh_converter": "gmshToFoam",
            "required_patches": ["inlet", "outlet", "walls"],
            "require_converged": False,
            "residual_target": 1e-4,
            "density": {"value": 1.225, "unit": "kg/m**3"},
            "timeout_seconds": 300,
        },
    )
    assert cfd["status"] == "succeeded"
    assert cfd["verification_status"] == "unverified"
    assert cfd["backend"] == "docker"
    metadata = cfd["metadata"]
    assert metadata["require_converged"] is False
    assert metadata["mesh_source_run_id"] == mesh_id
    assert metadata["mesh_source_adapter"] == "meshing"
    assert metadata["mesh_artifact"]["run_id"] == mesh_id
    assert metadata["mesh_artifact"]["run_adapter"] == "meshing"
    assert metadata["mesh_artifact"]["sha256"] == mesh_output["sha256"]
    assert metadata["mesh_length_unit"] == "mm"
    assert metadata["mesh_scale_to_m"] == 0.001
    assert metadata["blockMesh_command"] == []

    expected_patches = {"inlet", "outlet", "walls"}
    assert set(metadata["converted_patches"]) == expected_patches
    run_dir = project / "runs" / cfd["run_id"]
    boundary = run_dir / "stage" / "constant" / "polyMesh" / "boundary"
    assert parse_openfoam_boundary_patches(boundary.read_text(encoding="utf-8")) == (
        expected_patches
    )
    points_text = (boundary.parent / "points").read_text(encoding="utf-8")
    points = [
        [float(value) for value in row.split()]
        for row in re.findall(r"^\(([0-9eE+.\- ]+)\)$", points_text, re.MULTILINE)
    ]
    assert points
    assert [min(point[axis] for point in points) for axis in range(3)] == (
        pytest.approx([0.0, 0.0, 0.0])
    )
    assert [max(point[axis] for point in points) for axis in range(3)] == (
        pytest.approx([0.1, 0.02, 0.02])
    )

    report = _read_json(run_dir / "openfoam-report.json")
    assert report["require_converged"] is False
    assert report["commands"]["blockMesh"] == []
    converter_command = report["commands"]["gmshToFoam"]
    solver_command = report["commands"]["solver"]
    assert Path(converter_command[0]).name == "docker"
    assert converter_command[-4:] == [
        "gmshToFoam",
        "/work/engbench-gmsh.msh",
        "-case",
        "/work",
    ]
    assert solver_command[-3:] == ["simpleFoam", "-case", "/work"]

    solver_log_artifact = next(
        artifact
        for artifact in cfd["artifacts"]
        if artifact["role"] == "openfoam-solver-log"
        and artifact["path"].endswith("openfoam.stdout.log")
    )
    solver_log = (project / solver_log_artifact["path"]).read_text(encoding="utf-8")
    assert "Starting time loop" in solver_log
    assert "Time = 2" in solver_log
    assert solver_log.rstrip().endswith("End")

    final_residual = cfd["metrics"]["final_residual"]["value"]
    assert math.isfinite(final_residual)
    assert final_residual > 1e-4
    assert cfd["metrics"]["converged"]["value"] == 0.0
    assert cfd["metrics"]["pressure_drop"]["value"] > 0.0
    output_paths = {
        artifact["path"]
        for artifact in cfd["artifacts"]
        if artifact["role"] == "openfoam-output"
    }
    assert any(
        path.endswith("inletPressure/0/surfaceFieldValue.dat") for path in output_paths
    )
    assert any(
        path.endswith("outletPressure/0/surfaceFieldValue.dat") for path in output_paths
    )

    saved_cfd = _read_json(run_dir / "run.json")
    mesh_inputs = [item for item in saved_cfd["inputs"] if item["role"] == "mesh-msh"]
    assert len(mesh_inputs) == 1
    assert mesh_inputs[0]["path"] == mesh_output["path"]
    assert mesh_inputs[0]["sha256"] == mesh_output["sha256"]
    for artifact in cfd["artifacts"]:
        artifact_path = project / artifact["path"]
        assert artifact_path.is_file()
        assert _sha256(artifact_path) == artifact["sha256"]

    print(
        f"Real duct smoke: build={build_id} mesh={mesh_id} cfd={cfd['run_id']} "
        f"patches={sorted(expected_patches)} physical_counts={physical_counts} "
        f"final_residual={final_residual:.10g} converged=false"
    )
