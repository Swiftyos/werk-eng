"""Isolated MJCF loading, simulation, and dynamics metric production."""

from __future__ import annotations

import argparse
import importlib.util
import inspect
import json
import sys
import traceback
from pathlib import Path
from typing import Any

import mujoco
import numpy as np

from eng_core.adapters.runtime import safe_project_path
from eng_core.spine import sha256_file
from eng_core.units import as_quantity
from eng_core.verification import evaluate_requirement, summarize_status


def decode_parameters(value: Any) -> Any:
    """Decode quantity wire values while preserving ordinary nested parameters."""
    if isinstance(value, dict):
        if set(value) == {"value", "unit"}:
            return as_quantity(value)
        return {key: decode_parameters(item) for key, item in value.items()}
    if isinstance(value, list):
        return [decode_parameters(item) for item in value]
    return value


ARTIFACT_DESCRIPTOR_FIELDS = {
    "path",
    "project_path",
    "sha256",
    "role",
    "media_type",
    "run_id",
    "run_adapter",
}


def validate_build_artifacts(request: dict[str, Any]) -> dict[str, dict[str, str]]:
    """Recheck worker descriptors against contained files and their expected hashes."""

    project_dir = Path(request["project_dir"]).resolve()
    raw_artifacts = request.get("artifacts", {})
    if not isinstance(raw_artifacts, dict):
        raise ValueError("MuJoCo worker artifacts must be an object")
    validated: dict[str, dict[str, str]] = {}
    for alias, value in raw_artifacts.items():
        if not isinstance(alias, str) or not alias or not isinstance(value, dict):
            raise ValueError("Invalid MuJoCo worker artifact descriptor")
        if set(value) != ARTIFACT_DESCRIPTOR_FIELDS:
            raise ValueError(f"Invalid artifact descriptor fields for {alias!r}")
        if any(
            not isinstance(value.get(field), str) or not value.get(field)
            for field in ARTIFACT_DESCRIPTOR_FIELDS
        ):
            raise ValueError(
                f"Artifact descriptor values for {alias!r} must be strings"
            )
        if value["run_adapter"] != "cad_build":
            raise ValueError(f"Artifact {alias!r} was not produced by cad_build")
        raw_path = Path(value["path"])
        if not raw_path.is_absolute():
            raise ValueError(
                f"Artifact {alias!r} path must be absolute for project code"
            )
        try:
            path = safe_project_path(project_dir, value["project_path"])
            path.relative_to(project_dir)
        except ValueError as exc:
            raise ValueError(f"Unsafe build artifact path for {alias!r}") from exc
        if raw_path.resolve() != path:
            raise ValueError(f"Artifact path and project_path disagree for {alias!r}")
        if not path.is_file():
            raise ValueError(f"Build artifact is missing for {alias!r}: {path}")
        if sha256_file(path) != value["sha256"]:
            raise ValueError(f"Build artifact hash mismatch for {alias!r}: {path}")
        validated[alias] = {
            "path": str(path),
            "project_path": value["project_path"],
            "sha256": value["sha256"],
            "role": value["role"],
            "media_type": value["media_type"],
            "run_id": value["run_id"],
            "run_adapter": value["run_adapter"],
        }
    return validated


def _accepts_positional_arguments(signature: inspect.Signature, count: int) -> bool:
    try:
        signature.bind(*((None,) * count))
    except TypeError:
        return False
    return True


def load_project(request: dict[str, Any]) -> tuple[Any, str]:
    """Load project code after validation and revalidate its declared inputs after."""

    artifacts = validate_build_artifacts(request)
    script = Path(request["script"])
    spec = importlib.util.spec_from_file_location("eng_project_mujoco_model", script)
    if spec is None or spec.loader is None:
        raise ValueError(f"Cannot load project script {script}")
    module = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(Path(request["project_dir"])))
    spec.loader.exec_module(module)
    entrypoint = getattr(module, request["entrypoint"], None)
    if not callable(entrypoint):
        raise ValueError(f"Project script has no callable {request['entrypoint']!r}")
    try:
        signature = inspect.signature(entrypoint)
    except (TypeError, ValueError) as exc:
        raise ValueError("Cannot inspect MuJoCo entrypoint signature") from exc
    accepts_three = _accepts_positional_arguments(signature, 3)
    accepts_two = _accepts_positional_arguments(signature, 2)
    declarations = bool(request.get("build_artifacts_declared")) or bool(artifacts)
    if declarations and not accepts_three:
        raise ValueError(
            f"MuJoCo entrypoint {request['entrypoint']!r} must accept a third "
            "'artifacts' argument when build_artifacts are declared"
        )
    parameters = decode_parameters(request.get("parameters", {}))
    args = request.get("args", {})
    if accepts_three:
        project_artifacts = {alias: dict(value) for alias, value in artifacts.items()}
        value = entrypoint(parameters, args, project_artifacts)
    elif accepts_two:
        value = entrypoint(parameters, args)
    else:
        raise ValueError(
            "MuJoCo entrypoint must accept (parameters, args) or "
            "(parameters, args, artifacts)"
        )
    validate_build_artifacts(request)
    if not isinstance(value, str) or "<mujoco" not in value:
        raise ValueError("MuJoCo entrypoint must return an MJCF XML string")
    return module, value


def load_mjcf(request: dict[str, Any]) -> str:
    return load_project(request)[1]


def readonly_array(value: Any) -> np.ndarray:
    """Prevent a project callback from mutating simulator state through observations."""
    array = np.array(value, copy=True)
    array.setflags(write=False)
    return array


def decode_control(value: Any, actuator_count: int) -> tuple[np.ndarray, Any]:
    """Decode a control vector or {ctrl, diagnostics} callback result."""
    diagnostics = None
    command = value
    if isinstance(value, dict):
        if "ctrl" not in value or set(value) - {"ctrl", "diagnostics"}:
            raise ValueError(
                "MuJoCo controller mapping must contain only ctrl and optional diagnostics"
            )
        command = value["ctrl"]
        diagnostics = value.get("diagnostics")
    array = np.asarray(command, dtype=float)
    if array.shape != (actuator_count,):
        raise ValueError(
            f"MuJoCo controller returned shape {array.shape}; expected {(actuator_count,)}"
        )
    if not np.all(np.isfinite(array)):
        raise ValueError("MuJoCo controller returned non-finite commands")
    return array, diagnostics


def contact_rows(model: mujoco.MjModel, data: mujoco.MjData) -> list[dict[str, Any]]:
    rows = []
    for index in range(data.ncon):
        contact = data.contact[index]
        geom1 = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM, contact.geom1)
        geom2 = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM, contact.geom2)
        rows.append(
            {
                "geom1": geom1 or str(contact.geom1),
                "geom2": geom2 or str(contact.geom2),
                "distance": float(contact.dist),
                "position": contact.pos.tolist(),
            }
        )
    return rows


def run(request: dict[str, Any]) -> dict[str, Any]:
    module, xml = load_project(request)
    model_path = Path(request["model_path"])
    trajectory_path = Path(request["trajectory_path"])
    report_path = Path(request["report_path"])
    for path in (model_path, trajectory_path, report_path):
        path.parent.mkdir(parents=True, exist_ok=True)
    model_path.write_text(xml, encoding="utf-8")
    model = mujoco.MjModel.from_xml_string(xml)
    model.opt.timestep = float(request["timestep_seconds"])
    model.opt.enableflags |= mujoco.mjtEnableBit.mjENBL_ENERGY
    data = mujoco.MjData(model)
    control_entrypoint = request.get("control_entrypoint")
    controller = (
        getattr(module, control_entrypoint, None) if control_entrypoint else None
    )
    if control_entrypoint and not callable(controller):
        raise ValueError(
            f"Project script has no callable controller {control_entrypoint!r}"
        )
    parameters = decode_parameters(request.get("parameters", {}))
    args = request.get("args", {})
    controller_state: dict[str, Any] = {}
    steps = int(request["steps"])
    stride = int(request["trajectory_stride"])
    trajectory: list[dict[str, Any]] = []
    finite = True
    completed_steps = 0
    for step in range(steps):
        control_time = float(data.time)
        diagnostics = None
        if controller is not None:
            observation = {
                "time": control_time,
                "step": step,
                "qpos": readonly_array(data.qpos),
                "qvel": readonly_array(data.qvel),
                "ctrl": readonly_array(data.ctrl),
                "sensordata": readonly_array(data.sensordata),
            }
            command, diagnostics = decode_control(
                controller(observation, parameters, args, controller_state), model.nu
            )
            data.ctrl[:] = command
        commanded_ctrl = data.ctrl.copy()
        mujoco.mj_step(model, data)
        completed_steps = step + 1
        applied_ctrl = data.ctrl.copy()
        if not all(
            np.all(np.isfinite(value))
            for value in (
                data.qpos,
                data.qvel,
                commanded_ctrl,
                applied_ctrl,
                data.actuator_force,
                data.sensordata,
            )
        ):
            finite = False
        if step % stride == 0 or step == steps - 1:
            sample = {
                "step": completed_steps,
                "time": float(data.time),
                "control_time": control_time,
                "qpos": data.qpos.tolist(),
                "qvel": data.qvel.tolist(),
                "ctrl": commanded_ctrl.tolist(),
                "applied_ctrl": applied_ctrl.tolist(),
                "actuator_force": data.actuator_force.tolist(),
                "sensordata": data.sensordata.tolist(),
                "contacts": contact_rows(model, data),
            }
            if diagnostics is not None:
                # Validate and detach each sample from mutable project-owned diagnostics.
                snapshot = json.loads(json.dumps(diagnostics, allow_nan=False))
                sample["controller"] = snapshot
            trajectory.append(sample)
        if not finite:
            break
    # Controllers keep their existing signature; their project code is also fenced.
    validate_build_artifacts(request)
    metrics: dict[str, Any] = {
        "simulation.time": {"value": float(data.time), "unit": "s"},
        "simulation.steps": {"value": float(completed_steps), "unit": "count"},
        "simulation.finite": {"value": 1.0 if finite else 0.0, "unit": "count"},
        "energy.kinetic": {"value": float(data.energy[1]), "unit": "J"},
        "energy.potential": {"value": float(data.energy[0]), "unit": "J"},
    }
    for index in range(model.nbody):
        name = (
            mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY, index) or f"body_{index}"
        )
        for axis, value in zip("xyz", data.xpos[index], strict=False):
            metrics[f"body.{name}.position.{axis}"] = {
                "value": float(value),
                "unit": "m",
            }
    public_adapter = str(request.get("adapter") or "robotics_sim")
    requirements = [
        row
        for row in request.get("requirements", [])
        if row.get("adapter", "geometry_check") == public_adapter
    ]
    results = [
        evaluate_requirement(row, metrics, [report_path.name]) for row in requirements
    ]
    trajectory_path.write_text(
        json.dumps(
            {
                "model": model_path.name,
                "mujoco_version": mujoco.__version__,
                "timestep_seconds": model.opt.timestep,
                "control_entrypoint": control_entrypoint,
                "samples": trajectory,
            },
            indent=2,
            allow_nan=False,
        )
        + "\n",
        encoding="utf-8",
    )
    report = {
        "adapter": public_adapter,
        "implementation_name": str(request.get("implementation_name") or "mujoco"),
        "mujoco_version": mujoco.__version__,
        "metrics": metrics,
        "requirement_results": results,
        "verification_status": summarize_status(results),
        "steps": completed_steps,
        "finite": finite,
        "model_path": model_path.name,
        "trajectory_path": trajectory_path.name,
    }
    report_path.write_text(
        json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )
    return report


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True, type=Path)
    args = parser.parse_args()
    try:
        request = json.loads(args.request.read_text(encoding="utf-8"))
        result = run(request)
        print(json.dumps(result, allow_nan=False))
        return 0
    except Exception:
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
