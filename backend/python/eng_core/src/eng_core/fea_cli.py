"""CLI bridge for high-level declarative FEA preflight, solve, and load-case sweeps."""

from __future__ import annotations

import argparse
import json
import sys
import traceback
from pathlib import Path
from typing import Any

from .service import EngineeringService


def _project_dir(request: dict[str, Any]) -> Path:
    raw = str(request.get("project_path") or "").strip()
    if not raw:
        raise ValueError("project_path is required")
    return Path(raw).expanduser().resolve()


def _preflight(request: dict[str, Any]) -> dict[str, Any]:
    static_case = request.get("static_case")
    if not isinstance(static_case, dict):
        raise ValueError("static_case object is required")
    with EngineeringService(_project_dir(request)) as svc:
        return svc.fea_preflight(
            static_case=static_case,
            step_file=request.get("step_file"),
            mesh_size_mm=float(request.get("mesh_size_mm", 15.0)),
            element_order=int(request.get("element_order", 1)),
            parts=request.get("parts"),
            force_build=bool(request.get("force_build", False)),
            force_mesh=bool(request.get("force_mesh", False)),
            backend=str(request.get("backend") or "auto"),
        )


def _run(request: dict[str, Any]) -> dict[str, Any]:
    static_case = request.get("static_case")
    if not isinstance(static_case, dict):
        raise ValueError("static_case object is required")
    with EngineeringService(_project_dir(request)) as svc:
        return svc.fea_run(
            static_case=static_case,
            material=request.get("material", "s235jr"),
            analysis_type=str(request.get("analysis_type") or "static"),
            case_label=request.get("case_label"),
            required_safety_factor=float(request.get("required_safety_factor", 1.5)),
            step_file=request.get("step_file"),
            mesh_size_mm=float(request.get("mesh_size_mm", 15.0)),
            element_order=int(request.get("element_order", 1)),
            parts=request.get("parts"),
            featured=bool(request.get("featured", True)),
            case_key=request.get("case_key"),
            force_build=bool(request.get("force_build", False)),
            force_mesh=bool(request.get("force_mesh", False)),
            check_convergence=bool(request.get("check_convergence", False)),
            num_modes=int(request.get("num_modes", 5)),
            backend=str(request.get("backend") or "auto"),
        )


def _sweep(request: dict[str, Any]) -> dict[str, Any]:
    base_static_case = request.get("base_static_case")
    if not isinstance(base_static_case, dict):
        raise ValueError("base_static_case object is required")
    cases = request.get("cases")
    if not isinstance(cases, list) or not cases:
        raise ValueError("cases must be a non-empty list")
    with EngineeringService(_project_dir(request)) as svc:
        return svc.fea_sweep(
            base_static_case=base_static_case,
            cases=cases,
            material=request.get("material", "s235jr"),
            required_safety_factor=float(request.get("required_safety_factor", 1.5)),
            step_file=request.get("step_file"),
            mesh_size_mm=float(request.get("mesh_size_mm", 15.0)),
            element_order=int(request.get("element_order", 1)),
            parts=request.get("parts"),
            featured=bool(request.get("featured", True)),
            case_key=request.get("case_key"),
            force_build=bool(request.get("force_build", False)),
            force_mesh=bool(request.get("force_mesh", False)),
            backend=str(request.get("backend") or "auto"),
        )


def _cad_build(request: dict[str, Any]) -> dict[str, Any]:
    param_overrides = request.get("param_overrides")
    if param_overrides is not None and not isinstance(param_overrides, dict):
        raise ValueError("param_overrides must be an object when provided")
    with EngineeringService(_project_dir(request)) as svc:
        return svc.cad_build(
            param_overrides=param_overrides,
            save_to_spine=bool(request.get("save_to_spine", False)),
            export_glb=bool(request.get("export_glb", True)),
            export_step=bool(request.get("export_step", True)),
        )


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    try:
        if raw_argv and raw_argv[0] == "cad-build":
            sub = argparse.ArgumentParser(description="eng_core CAD build subcommand")
            sub.add_argument("--project", required=True, help="Project directory path")
            sub.add_argument(
                "--param",
                action="append",
                default=[],
                help="Parameter override in key=value form (repeatable)",
            )
            sub.add_argument(
                "--params-json",
                default=None,
                help="JSON object of parameter overrides",
            )
            sub.add_argument("--save-to-spine", action="store_true", default=False)
            sub.add_argument("--no-glb", action="store_true", default=False)
            sub.add_argument("--no-step", action="store_true", default=False)
            sub_args = sub.parse_args(raw_argv[1:])
            overrides: dict[str, Any] = {}
            if sub_args.params_json:
                parsed = json.loads(sub_args.params_json)
                if not isinstance(parsed, dict):
                    raise ValueError("--params-json must decode to a JSON object")
                overrides.update(parsed)
            for item in sub_args.param:
                if "=" not in item:
                    raise ValueError(f"--param must be key=value, got {item!r}")
                k, v = item.split("=", 1)
                overrides[k.strip()] = v.strip()
            result = _cad_build(
                {
                    "project_path": sub_args.project,
                    "param_overrides": overrides or None,
                    "save_to_spine": sub_args.save_to_spine,
                    "export_glb": not sub_args.no_glb,
                    "export_step": not sub_args.no_step,
                }
            )
        else:
            parser = argparse.ArgumentParser(description="eng_core FEA CLI bridge")
            parser.add_argument("--request", type=Path, required=True, help="JSON request file")
            args = parser.parse_args(raw_argv)
            request = json.loads(args.request.read_text(encoding="utf-8"))
            operation = request.get("operation")
            if operation == "preflight":
                result = _preflight(request)
            elif operation == "run":
                result = _run(request)
            elif operation == "sweep":
                result = _sweep(request)
            elif operation in ("cad-build", "cad_build"):
                result = _cad_build(request)
            else:
                raise ValueError(f"Unknown fea_cli operation: {operation!r}")
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        print(f"fea_cli error ({type(exc).__name__}): {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
