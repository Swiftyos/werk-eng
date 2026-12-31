from __future__ import annotations

import hashlib
import json
import math
import shutil
import textwrap
from pathlib import Path
from typing import Any

import pytest
import yaml
from eng_core.adapters import mujoco_worker
from eng_core.adapters.base import AdapterContext, AdapterError
from eng_core.adapters.mujoco_adapter import RoboticsSimAdapter
from eng_core.models import Artifact
from eng_core.service import EngineeringService
from eng_core.spine import load_spine, sha256_file

ROOT = Path(__file__).resolve().parents[3]
CAD_SAMPLE = ROOT / "examples" / "bracket_assembly"
BUILD_RUN_ID = "build-run"

THREE_ARGUMENT_SCRIPT = '''
import json
from pathlib import Path


def build(parameters, args, artifacts):
    mesh = artifacts["mesh"]
    path = Path(mesh["path"])
    if not path.is_absolute():
        raise ValueError("project code requires an absolute artifact path")
    payload = json.loads(path.read_text(encoding="utf-8"))
    return f"""<mujoco><!-- {mesh["run_id"]}:{mesh["role"]}:{len(payload["vertices"])} -->
  <worldbody>
    <body name="mass" pos="0 0 1">
      <freejoint name="free"/>
      <geom type="sphere" size="0.1" mass="1"/>
    </body>
  </worldbody>
</mujoco>"""
'''


def _artifact(
    project: Path,
    relative_path: str,
    role: str = "geometry-exchange",
    content: str = '{"vertices": [[0, 0, 0], [1, 1, 1]], "triangles": []}',
    media_type: str = "application/json",
) -> Artifact:
    path = project / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return Artifact(
        path=relative_path,
        sha256=sha256_file(path),
        role=role,
        media_type=media_type,
    )


def _record_run(
    project: Path,
    artifacts: list[Artifact],
    *,
    run_id: str = BUILD_RUN_ID,
    adapter: str = "cad_build",
) -> None:
    run_dir = project / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    manifest = {
        "run_id": run_id,
        "status": "succeeded",
        "adapter": adapter,
        "spine_sha256": sha256_file(project / "spine.yaml"),
        "source_hashes": {},
        "inputs": [],
        "outputs": [artifact.model_dump(mode="json") for artifact in artifacts],
    }
    (run_dir / "run.json").write_text(json.dumps(manifest), encoding="utf-8")


def _write_declarations(project: Path, declarations: dict[str, Any]) -> None:
    spine_path = project / "spine.yaml"
    raw = yaml.safe_load(spine_path.read_text())
    raw["metadata"]["robotics_sim"]["build_artifacts"] = declarations
    spine_path.write_text(yaml.safe_dump(raw, sort_keys=False), encoding="utf-8")


def _project(tmp_path: Path, declarations: dict[str, Any]) -> Path:
    project = tmp_path / "project"
    (project / "scripts").mkdir(parents=True)
    (project / "scripts" / "model.py").write_text(
        textwrap.dedent(THREE_ARGUMENT_SCRIPT), encoding="utf-8"
    )
    spine = {
        "schema_version": 1,
        "project": {"name": "mujoco_handoff", "default_length_unit": "m"},
        "metadata": {
            "robotics_sim": {
                "script": "scripts/model.py",
                "entrypoint": "build",
                "duration": {"value": 0.004, "unit": "s"},
                "timestep": {"value": 0.002, "unit": "s"},
                "build_artifacts": declarations,
            }
        },
        "root": {
            "id": "root",
            "kind": "system",
            "parameters": {},
            "requirements": [],
            "children": [],
        },
    }
    (project / "spine.yaml").write_text(
        yaml.safe_dump(spine, sort_keys=False), encoding="utf-8"
    )
    return project


def _context(project: Path, build_run_id: str | None = BUILD_RUN_ID) -> AdapterContext:
    run_dir = project / "runs" / "simulation-run"
    run_dir.mkdir(parents=True, exist_ok=True)
    return AdapterContext(
        project_dir=project,
        run_dir=run_dir,
        spine=load_spine(project),
        parameters={} if build_run_id is None else {"build_run_id": build_run_id},
    )


def _worker_request(
    project: Path, script: Path, artifact: Artifact, *, declared: bool = True
) -> dict[str, Any]:
    return {
        "project_dir": str(project.resolve()),
        "script": str(script),
        "entrypoint": "build",
        "parameters": {},
        "args": {},
        "build_artifacts_declared": declared,
        "artifacts": {
            "mesh": {
                "path": str((project / artifact.path).resolve()),
                "project_path": artifact.path,
                "sha256": artifact.sha256,
                "role": artifact.role,
                "media_type": artifact.media_type,
                "run_id": BUILD_RUN_ID,
                "run_adapter": "cad_build",
            }
        },
    }


@pytest.mark.parametrize(
    "explicit_run", [False, True], ids=["force-build", "earlier-run"]
)
def test_mujoco_resolves_declared_cad_outputs_and_passes_descriptors(
    tmp_path: Path, explicit_run: bool
) -> None:
    declaration: dict[str, Any] = {"role": "geometry-exchange"}
    project = _project(tmp_path, {"mesh": declaration})
    artifact = _artifact(project, "artifacts/build-run/root.mesh.json")
    if explicit_run:
        declaration.update(
            run_id=BUILD_RUN_ID, path=artifact.path, sha256=artifact.sha256
        )
        _write_declarations(project, {"mesh": declaration})
    _record_run(project, [artifact])
    context = _context(project, None if explicit_run else BUILD_RUN_ID)

    result = RoboticsSimAdapter().run(context)

    descriptor = result.metadata["build_artifacts"]["mesh"]
    assert descriptor == {
        "path": artifact.path,
        "sha256": artifact.sha256,
        "role": artifact.role,
        "media_type": artifact.media_type,
        "run_id": BUILD_RUN_ID,
        "run_adapter": "cad_build",
    }
    assert result.inputs[0] == artifact
    request = json.loads((context.run_dir / "mujoco-request.json").read_text())
    assert request["artifacts"]["mesh"] == {
        "path": str((project / artifact.path).resolve()),
        "project_path": artifact.path,
        "sha256": artifact.sha256,
        "role": artifact.role,
        "media_type": artifact.media_type,
        "run_id": BUILD_RUN_ID,
        "run_adapter": "cad_build",
    }
    model = (context.run_dir / "model.mjcf").read_text()
    assert f"{BUILD_RUN_ID}:geometry-exchange:2" in model


def test_mujoco_declaration_without_run_id_requires_force_build_context(
    tmp_path: Path,
) -> None:
    project = _project(tmp_path, {"mesh": {"role": "geometry-exchange"}})
    artifact = _artifact(project, "artifacts/build-run/root.mesh.json")
    _record_run(project, [artifact])

    with pytest.raises(AdapterError, match="build_run_id.*force_build"):
        RoboticsSimAdapter().run(_context(project, None))


@pytest.mark.parametrize("case", ["role", "adapter", "missing-run"])
def test_mujoco_rejects_wrong_artifact_roles_and_runs(
    tmp_path: Path, case: str
) -> None:
    declaration: dict[str, Any] = {
        "role": "step-ap242" if case == "role" else "geometry-exchange"
    }
    if case == "missing-run":
        declaration["run_id"] = "missing-run"
    project = _project(tmp_path, {"mesh": declaration})
    artifact = _artifact(project, "artifacts/build-run/root.mesh.json")
    _record_run(
        project,
        [artifact],
        adapter="geometry_check" if case == "adapter" else "cad_build",
    )
    expected = {
        "role": "Expected exactly one output",
        "adapter": "not 'cad_build'",
        "missing-run": "Referenced run not found",
    }[case]

    with pytest.raises(AdapterError, match=expected):
        RoboticsSimAdapter().run(
            _context(project, None if case == "missing-run" else BUILD_RUN_ID)
        )


@pytest.mark.parametrize("case", ["unsafe", "tampered"])
def test_mujoco_rejects_unsafe_and_tampered_recorded_outputs(
    tmp_path: Path, case: str
) -> None:
    project = _project(tmp_path, {"mesh": {"role": "geometry-exchange"}})
    relative = (
        "../outside.json" if case == "unsafe" else "artifacts/build-run/mesh.json"
    )
    artifact = _artifact(project, relative)
    _record_run(project, [artifact])
    if case == "tampered":
        (project / artifact.path).write_text("tampered", encoding="utf-8")
    expected = "Unsafe output artifact path" if case == "unsafe" else "changed"

    with pytest.raises(AdapterError, match=expected):
        RoboticsSimAdapter().run(_context(project))


def test_mujoco_two_argument_entrypoint_without_declarations_is_compatible(
    tmp_path: Path,
) -> None:
    script = tmp_path / "legacy.py"
    expected = "<mujoco>\n  <worldbody/>\n</mujoco>\n"
    script.write_text(
        textwrap.dedent(
            f"""
            def build(parameters, args):
                assert parameters == {{"answer": 42}}
                assert args == {{"token": "same"}}
                return {expected!r}
            """
        ),
        encoding="utf-8",
    )
    request = {
        "project_dir": str(tmp_path),
        "script": str(script),
        "entrypoint": "build",
        "parameters": {"answer": 42},
        "args": {"token": "same"},
    }

    _, xml = mujoco_worker.load_project(request)

    assert xml == expected


def test_mujoco_declarations_reject_incompatible_entrypoint_before_call(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    artifact = _artifact(project, "artifacts/build-run/mesh.json")
    marker = tmp_path / "called"
    script = project / "legacy.py"
    script.write_text(
        textwrap.dedent(
            f"""
            from pathlib import Path

            def build(parameters, args):
                Path({str(marker)!r}).write_text("called")
                return "<mujoco/>"
            """
        ),
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="third .*artifacts"):
        mujoco_worker.load_project(_worker_request(project, script, artifact))
    assert not marker.exists()


def test_mujoco_entrypoint_type_error_is_not_retried(tmp_path: Path) -> None:
    calls = tmp_path / "calls"
    script = tmp_path / "raises.py"
    script.write_text(
        textwrap.dedent(
            f"""
            from pathlib import Path

            def build(parameters, args, artifacts):
                with Path({str(calls)!r}).open("a") as stream:
                    stream.write("call\\n")
                raise TypeError("inside entrypoint")
            """
        ),
        encoding="utf-8",
    )
    request = {
        "project_dir": str(tmp_path),
        "script": str(script),
        "entrypoint": "build",
        "parameters": {},
        "args": {},
    }

    with pytest.raises(TypeError, match="inside entrypoint"):
        mujoco_worker.load_project(request)
    assert calls.read_text() == "call\n"


def test_mujoco_worker_rejects_unsafe_artifact_before_project_import(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    artifact = _artifact(project, "artifacts/build-run/mesh.json")
    outside = tmp_path / "outside.json"
    outside.write_text((project / artifact.path).read_text(), encoding="utf-8")
    marker = tmp_path / "imported"
    script = project / "model.py"
    script.write_text(
        f"from pathlib import Path\nPath({str(marker)!r}).write_text('imported')\n",
        encoding="utf-8",
    )
    request = _worker_request(project, script, artifact)
    request["artifacts"]["mesh"]["path"] = str(outside.resolve())
    request["artifacts"]["mesh"]["project_path"] = "../outside.json"

    with pytest.raises(ValueError, match="Unsafe build artifact path"):
        mujoco_worker.load_project(request)
    assert not marker.exists()


def test_mujoco_worker_rejects_tampered_artifact_before_project_import(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    artifact = _artifact(project, "artifacts/build-run/mesh.json")
    marker = tmp_path / "imported"
    script = project / "model.py"
    script.write_text(
        f"from pathlib import Path\nPath({str(marker)!r}).write_text('imported')\n",
        encoding="utf-8",
    )
    request = _worker_request(project, script, artifact)
    (project / artifact.path).write_text("tampered", encoding="utf-8")

    with pytest.raises(ValueError, match="hash mismatch"):
        mujoco_worker.load_project(request)
    assert not marker.exists()


def test_mujoco_worker_revalidates_artifact_after_project_code(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    artifact = _artifact(project, "artifacts/build-run/mesh.json")
    script = project / "model.py"
    script.write_text(
        textwrap.dedent(
            """
            from pathlib import Path

            def build(parameters, args, artifacts):
                Path(artifacts["mesh"]["path"]).write_text("tampered")
                return "<mujoco/>"
            """
        ),
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="hash mismatch"):
        mujoco_worker.load_project(_worker_request(project, script, artifact))
    assert (project / artifact.path).read_text() == "tampered"


@pytest.mark.slow
def test_real_solidcraft_mesh_and_step_handoff_to_mujoco_free_fall(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    shutil.copytree(
        CAD_SAMPLE,
        project,
        ignore=shutil.ignore_patterns("runs", "artifacts", "__pycache__"),
    )
    spine_path = project / "spine.yaml"
    raw = yaml.safe_load(spine_path.read_text())
    root = raw["root"]["children"][0]
    root.update(
        id="falling_plate",
        ports=[],
        variants=[],
        children=[],
        requirements=[
            {
                "id": "finite_dynamics",
                "description": "The handed-off model must remain finite.",
                "category": "safety",
                "adapter": "robotics_sim",
                "metric": "simulation.finite",
                "operator": "==",
                "target": {"value": 1, "unit": "count"},
            }
        ],
    )
    raw["root"] = root
    raw["project"]["name"] = "solidcraft_mujoco_handoff"
    raw["metadata"] = {
        "robotics_sim": {
            "script": "scripts/falling_model.py",
            "entrypoint": "build",
            "duration": {"value": 0.05, "unit": "s"},
            "timestep": {"value": 0.002, "unit": "s"},
            "trajectory_stride": 5,
            "build_artifacts": {
                "mesh": {"role": "geometry-exchange"},
                "step": {"role": "step-ap242"},
            },
        }
    }
    spine_path.write_text(yaml.safe_dump(raw, sort_keys=False), encoding="utf-8")
    (project / "scripts" / "falling_model.py").write_text(
        textwrap.dedent(
            '''
            import hashlib
            import json
            from pathlib import Path


            def build(parameters, args, artifacts):
                for alias in ("mesh", "step"):
                    descriptor = artifacts[alias]
                    path = Path(descriptor["path"])
                    assert path.is_absolute()
                    assert not Path(descriptor["project_path"]).is_absolute()
                    assert descriptor["run_adapter"] == "cad_build"
                    assert hashlib.sha256(path.read_bytes()).hexdigest() == descriptor["sha256"]

                step = Path(artifacts["step"]["path"]).read_text(encoding="utf-8")
                assert "AP242_MANAGED_MODEL_BASED_3D_ENGINEERING" in step
                mesh = json.loads(Path(artifacts["mesh"]["path"]).read_text())
                scale = {"mm": 0.001, "cm": 0.01, "m": 1.0}[mesh["length_unit"]]
                vertices = mesh["vertices"]
                extents = [
                    (max(vertex[axis] for vertex in vertices)
                     - min(vertex[axis] for vertex in vertices)) * scale
                    for axis in range(3)
                ]
                assert min(extents) > 0

                # Project-owned dynamics choices: a box proxy, explicit mass and free joint.
                mass = 0.75
                initial_z = 1.0
                gravity = 9.81
                sizes = [extent / 2 for extent in extents]
                return f"""<mujoco model="solidcraft_free_fall">
                  <option gravity="0 0 -{gravity}" timestep="0.002"/>
                  <worldbody>
                    <body name="plate" pos="0 0 {initial_z}">
                      <freejoint name="plate_free"/>
                      <geom name="plate_proxy" type="box" size="{sizes[0]} {sizes[1]} {sizes[2]}" mass="{mass}"/>
                    </body>
                  </worldbody>
                </mujoco>"""
            '''
        ),
        encoding="utf-8",
    )

    service = EngineeringService(project)  # Default backend is real SolidCraft.
    result = service.run("robotics_sim", force_build=True)

    assert result["status"] == "succeeded"
    assert result["verification_status"] == "pass"
    build_run_id = result["build_run_id"]
    assert build_run_id is not None
    build_record = service.get_run(build_run_id)
    assert build_record["adapter"] == "cad_build"
    assert build_record["metadata"]["cad_implementation"] == "solidcraft"
    assert build_record["metadata"]["solidcraft_version"]
    record = service.get_run(result["run_id"])
    build_outputs = {row["role"]: row for row in build_record["outputs"]}
    assert set(record["metadata"]["build_artifacts"]) == {"mesh", "step"}
    for descriptor in record["metadata"]["build_artifacts"].values():
        output = build_outputs[descriptor["role"]]
        assert descriptor == {
            "path": output["path"],
            "sha256": output["sha256"],
            "role": output["role"],
            "media_type": output["media_type"],
            "run_id": build_run_id,
            "run_adapter": "cad_build",
        }
        assert not Path(descriptor["path"]).is_absolute()
        assert (
            hashlib.sha256((project / descriptor["path"]).read_bytes()).hexdigest()
            == descriptor["sha256"]
        )
        assert output in record["inputs"]

    request = json.loads(
        (project / "runs" / result["run_id"] / "mujoco-request.json").read_text()
    )
    for alias, descriptor in record["metadata"]["build_artifacts"].items():
        assert request["artifacts"][alias]["path"] == str(
            (project / descriptor["path"]).resolve()
        )
        assert request["artifacts"][alias]["project_path"] == descriptor["path"]

    model_xml = (project / record["metadata"]["model_path"]).read_text()
    assert '<freejoint name="plate_free"/>' in model_xml
    assert 'mass="0.75"' in model_xml
    trajectory = json.loads(
        (project / record["metadata"]["trajectory_path"]).read_text()
    )
    samples = trajectory["samples"]
    assert samples
    assert all(
        math.isfinite(value)
        for sample in samples
        for key in ("qpos", "qvel")
        for value in sample[key]
    )
    final = samples[-1]
    time = float(final["time"])
    timestep = float(trajectory["timestep_seconds"])
    gravity = 9.81
    initial_z = 1.0
    # MuJoCo's default semi-implicit Euler free-fall known answer.
    expected_z = initial_z - 0.5 * gravity * time * (time + timestep)
    assert final["qpos"][2] == pytest.approx(expected_z, abs=1e-9)
    assert final["qvel"][2] == pytest.approx(-gravity * time, abs=1e-9)
    assert result["metrics"]["simulation.finite"]["value"] == 1
    assert service.inspect()["stale"] is False
