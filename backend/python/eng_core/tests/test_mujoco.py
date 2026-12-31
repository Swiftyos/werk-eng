from __future__ import annotations

import json
import shutil
import textwrap
from pathlib import Path

import mujoco
import pytest
import yaml
from eng_core.adapters import mujoco_worker
from eng_core.service import EngineeringService

ROOT = Path(__file__).resolve().parents[3]
SAMPLE = ROOT / "examples" / "mujoco_pendulum"


@pytest.mark.slow
@pytest.mark.parity
def test_mujoco_runs_without_cad_and_records_dynamics_provenance(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    shutil.copytree(
        SAMPLE,
        project,
        ignore=shutil.ignore_patterns("runs", "artifacts", "__pycache__"),
    )
    spine_path = project / "spine.yaml"
    raw = yaml.safe_load(spine_path.read_text())
    raw["root"]["parameters"]["length"] = {"value": 50, "unit": "cm"}
    raw["root"]["parameters"]["mass"] = {"value": 500, "unit": "g"}
    spine_path.write_text(yaml.safe_dump(raw, sort_keys=False))
    service = EngineeringService(project)
    result = service.run("robotics_sim")
    assert result["build_run_id"] is None
    assert result["status"] == "succeeded"
    assert result["verification_status"] == "pass"
    assert result["metrics"]["simulation.steps"]["value"] == 50
    assert result["metrics"]["simulation.finite"]["value"] == 1
    assert result["metrics"]["energy.potential"]["value"] != 0
    assert {
        row["requirement_id"]: row["status"] for row in result["requirement_results"]
    } == {
        "simulated_duration": "pass",
        "finite_dynamics": "pass",
    }
    roles = {artifact["role"] for artifact in result["artifacts"]}
    assert {"solver-report", "mujoco-mjcf", "mujoco-trajectory"} <= roles
    record = service.get_run(result["run_id"])
    assert record["metadata"]["dynamics_adapter"] == "robotics_sim"
    assert "build_run_id" not in record["metadata"]
    assert any(item["path"] == "scripts/pendulum.py" for item in record["inputs"])
    model_xml = (project / record["metadata"]["model_path"]).read_text()
    assert 'pos="0 0 -0.5"' in model_xml
    assert 'mass="0.5"' in model_xml
    assert all(
        not item["path"].startswith("/")
        for item in record["inputs"] + record["outputs"]
    )
    trajectory = json.loads(
        (project / record["metadata"]["trajectory_path"]).read_text()
    )
    assert trajectory["samples"]
    assert service.inspect()["stale"] is False
    script = project / "scripts" / "pendulum.py"
    script.write_text(script.read_text() + "\n# dynamics source change\n")
    assert service.inspect()["stale"] is True


@pytest.mark.slow
@pytest.mark.parity
def test_mujoco_run_parameters_can_supply_metadata_without_spine_edits(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    shutil.copytree(
        SAMPLE,
        project,
        ignore=shutil.ignore_patterns("runs", "artifacts", "__pycache__"),
    )
    spine_path = project / "spine.yaml"
    raw = yaml.safe_load(spine_path.read_text())
    raw["metadata"].pop("robotics_sim")
    spine_path.write_text(yaml.safe_dump(raw, sort_keys=False))

    result = EngineeringService(project).run(
        "robotics_sim",
        parameters={
            "mujoco": {
                "script": "scripts/pendulum.py",
                "duration": {"value": 0.1, "unit": "s"},
                "timestep": {"value": 0.002, "unit": "s"},
                "trajectory_stride": 5,
            }
        },
    )

    assert result["status"] == "succeeded"
    assert result["metrics"]["simulation.steps"]["value"] == 50
    assert result["metadata"]["mujoco_version"] == mujoco.__version__


@pytest.mark.parity
def test_mujoco_project_controller_known_answer_and_trajectory(tmp_path: Path) -> None:
    script = tmp_path / "controller_model.py"
    script.write_text(
        textwrap.dedent('''
        def build(parameters, args):
            return """<mujoco>
              <option gravity="0 0 0"/>
              <worldbody>
                <body name="mass">
                  <joint name="slide" type="slide" axis="1 0 0"/>
                  <geom type="sphere" size="0.1" mass="1"/>
                </body>
              </worldbody>
              <actuator><general name="force" joint="slide" gear="1" ctrlrange="-2 2"/></actuator>
              <sensor><framepos name="position" objtype="body" objname="mass"/></sensor>
            </mujoco>"""

        def control(observation, parameters, args, state):
            state["calls"] = state.get("calls", 0) + 1
            error = 1.0 - float(observation["qpos"][0])
            command = max(-2.0, min(2.0, 9.0 * error - 6.0 * float(observation["qvel"][0])))
            return {"ctrl": [command], "diagnostics": {"call": state["calls"], "error": error}}
    ''')
    )
    request = {
        "project_dir": str(tmp_path),
        "script": str(script),
        "entrypoint": "build",
        "control_entrypoint": "control",
        "parameters": {},
        "args": {},
        "timestep_seconds": 0.01,
        "steps": 300,
        "trajectory_stride": 1,
        "model_path": str(tmp_path / "model.mjcf"),
        "trajectory_path": str(tmp_path / "trajectory.json"),
        "report_path": str(tmp_path / "report.json"),
        "requirements": [],
    }

    report = mujoco_worker.run(request)
    trajectory = json.loads((tmp_path / "trajectory.json").read_text())

    assert report["finite"] is True
    assert report["steps"] == 300
    assert abs(trajectory["samples"][-1]["qpos"][0] - 1.0) < 0.02
    assert trajectory["samples"][0]["ctrl"] == [2.0]
    assert trajectory["samples"][0]["controller"]["call"] == 1
    assert trajectory["samples"][-1]["controller"]["call"] == 300
    assert {"applied_ctrl", "actuator_force", "sensordata", "contacts"} <= set(
        trajectory["samples"][0]
    )


@pytest.mark.parity
def test_mujoco_controller_snapshots_reused_mutable_nested_diagnostics(
    tmp_path: Path,
) -> None:
    script = tmp_path / "mutable_diagnostics_model.py"
    script.write_text(
        textwrap.dedent('''
        def build(parameters, args):
            return """<mujoco>
              <option gravity="0 0 0"/>
              <worldbody>
                <body name="mass">
                  <joint name="slide" type="slide" axis="1 0 0"/>
                  <geom type="sphere" size="0.1" mass="1"/>
                </body>
              </worldbody>
              <actuator><general name="force" joint="slide" gear="1" ctrlrange="-2 2"/></actuator>
            </mujoco>"""

        def control(observation, parameters, args, state):
            events = state.setdefault("events", [])
            events.append({"step": observation["step"]})
            return {"ctrl": [0.0], "diagnostics": {
                "events": events,
                "nested": {"history": events},
            }}
    ''')
    )
    request = {
        "project_dir": str(tmp_path),
        "script": str(script),
        "entrypoint": "build",
        "control_entrypoint": "control",
        "parameters": {},
        "args": {},
        "timestep_seconds": 0.01,
        "steps": 3,
        "trajectory_stride": 1,
        "model_path": str(tmp_path / "model.mjcf"),
        "trajectory_path": str(tmp_path / "trajectory.json"),
        "report_path": str(tmp_path / "report.json"),
        "requirements": [],
    }

    mujoco_worker.run(request)
    samples = json.loads((tmp_path / "trajectory.json").read_text())["samples"]

    assert [sample["controller"] for sample in samples] == [
        {
            "events": [{"step": 0}],
            "nested": {"history": [{"step": 0}]},
        },
        {
            "events": [{"step": 0}, {"step": 1}],
            "nested": {"history": [{"step": 0}, {"step": 1}]},
        },
        {
            "events": [{"step": 0}, {"step": 1}, {"step": 2}],
            "nested": {"history": [{"step": 0}, {"step": 1}, {"step": 2}]},
        },
    ]


def test_mujoco_controller_rejects_invalid_command_vectors() -> None:
    with pytest.raises(ValueError, match="expected"):
        mujoco_worker.decode_control([1.0, 2.0], 1)
    with pytest.raises(ValueError, match="non-finite"):
        mujoco_worker.decode_control([float("nan")], 1)
