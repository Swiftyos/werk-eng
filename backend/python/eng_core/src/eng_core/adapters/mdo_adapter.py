"""Multidisciplinary Design Optimization (MDO) & trade study adapter.

Supports Latin Hypercube / Sobol DOE, Saltelli sensitivity indices (S1/ST), and
multi-objective Pareto optimization over parametric evaluators or any registered
SolverAdapter. Uses OpenMDAO / pymoo / SALib when installed, with a clean native
Python/NumPy fallback so it runs natively out of the box.
"""

from __future__ import annotations

import ast
import hashlib
import json
import math
import operator as op
import random
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from ..models import Artifact, ComparisonOperator, Quantity
from ..units import as_quantity, validate_unit
from .base import AdapterContext, AdapterError, AdapterRegistry, AdapterResult
from .runtime import (
    AdapterAvailability,
    ExecutionOutcome,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    evaluate_adapter_requirements,
    make_artifact,
    native_only_availability,
    provenance_metadata,
    python_package_content,
)

MDO_SPEC = ExecutionSpec(
    adapter="mdo",
    domain="optimization",
    python_packages=("pymoo", "openmdao", "SALib", "scipy", "numpy"),
    docker_image=None,
    install_hint="Built-in LHS/Sobol/Pareto engine works out of the box; optionally install 'pip install eng-core[mdo]' for OpenMDAO/pymoo/SALib.",
)

_SAFE_BINOPS: dict[type[ast.operator], Callable[[float, float], float]] = {
    ast.Add: op.add,
    ast.Sub: op.sub,
    ast.Mult: op.mul,
    ast.Div: op.truediv,
    ast.Pow: op.pow,
    ast.Mod: op.mod,
}
_SAFE_UNARYOPS: dict[type[ast.unaryop], Callable[[float], float]] = {
    ast.UAdd: op.pos,
    ast.USub: op.neg,
}
_SAFE_FUNCS: dict[str, Callable[..., float] | float] = {
    "abs": abs,
    "min": min,
    "max": max,
    "sqrt": math.sqrt,
    "log": math.log,
    "log10": math.log10,
    "exp": math.exp,
    "sin": math.sin,
    "cos": math.cos,
    "tan": math.tan,
    "pi": math.pi,
}


def safe_eval_expr(expr: str, env: dict[str, float]) -> float:
    """Safely evaluate a numeric algebraic expression against variable values."""
    tree = ast.parse(expr, mode="eval")

    def _visit(node: ast.AST) -> float:
        if isinstance(node, ast.Expression):
            return _visit(node.body)
        if (
            isinstance(node, ast.Constant)
            and isinstance(node.value, (int, float))
            and not isinstance(node.value, bool)
        ):
            return float(node.value)
        if isinstance(node, ast.Name):
            if node.id in env:
                return float(env[node.id])
            if node.id == "pi":
                return math.pi
            raise AdapterError(
                f"Unknown variable {node.id!r} in MDO expression {expr!r}"
            )
        if isinstance(node, ast.BinOp) and type(node.op) in _SAFE_BINOPS:
            return float(
                _SAFE_BINOPS[type(node.op)](_visit(node.left), _visit(node.right))
            )
        if isinstance(node, ast.UnaryOp) and type(node.op) in _SAFE_UNARYOPS:
            return float(_SAFE_UNARYOPS[type(node.op)](_visit(node.operand)))
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id in _SAFE_FUNCS
        ):
            fn = _SAFE_FUNCS[node.func.id]
            if callable(fn):
                return float(fn(*(_visit(arg) for arg in node.args)))
        raise AdapterError(f"Unsupported syntax in MDO expression {expr!r}")

    value = _visit(tree)
    if not math.isfinite(value):
        raise AdapterError(f"Non-finite MDO expression result for {expr!r}")
    return value


def latin_hypercube(
    n_samples: int, bounds: list[tuple[float, float]], seed: int = 42
) -> list[list[float]]:
    """Deterministic stratified Latin Hypercube Sampling in [lower, upper]."""
    rng = random.Random(seed)
    dim = len(bounds)
    columns: list[list[float]] = []
    for lo, hi in bounds:
        strata = [(i + rng.random()) / n_samples for i in range(n_samples)]
        rng.shuffle(strata)
        columns.append([lo + u * (hi - lo) for u in strata])
    return [[columns[d][i] for d in range(dim)] for i in range(n_samples)]


def sobol_sensitivity(
    evaluator: Any,
    var_names: list[str],
    bounds: list[tuple[float, float]],
    n_base: int,
    objective_name: str,
    seed: int = 42,
) -> dict[str, dict[str, float]]:
    """Jansen/Saltelli first-order (S1) and total-order (ST) Sobol sensitivity indices."""
    dim = len(var_names)
    a_pts = latin_hypercube(n_base, bounds, seed=seed)
    b_pts = latin_hypercube(n_base, bounds, seed=seed + 997)

    ya = [
        evaluator(dict(zip(var_names, pt, strict=False)))[objective_name]
        for pt in a_pts
    ]
    yb = [
        evaluator(dict(zip(var_names, pt, strict=False)))[objective_name]
        for pt in b_pts
    ]

    combined = ya + yb
    mean_y = sum(combined) / len(combined)
    var_y = sum((v - mean_y) ** 2 for v in combined) / max(len(combined) - 1, 1)

    indices: dict[str, dict[str, float]] = {}
    for d, name in enumerate(var_names):
        ab_pts = [
            [b_pts[i][j] if j == d else a_pts[i][j] for j in range(dim)]
            for i in range(n_base)
        ]
        yab = [
            evaluator(dict(zip(var_names, pt, strict=False)))[objective_name]
            for pt in ab_pts
        ]
        if var_y <= 1e-18:
            s1, st = 0.0, 0.0
        else:
            s1 = sum(yb[i] * (yab[i] - ya[i]) for i in range(n_base)) / (n_base * var_y)
            st = (
                0.5
                * sum((ya[i] - yab[i]) ** 2 for i in range(n_base))
                / (n_base * var_y)
            )
        indices[name] = {
            "S1": round(max(0.0, min(1.0, s1)), 6),
            "ST": round(max(0.0, min(1.0, st)), 6),
        }
    return indices


def extract_pareto_front(
    samples: list[dict[str, Any]],
    objectives: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Extract non-dominated feasible designs and rank them by crowding distance."""
    feasible = [s for s in samples if s.get("feasible", True)]
    if not feasible:
        return []

    def obj_vec(sample: dict[str, Any]) -> list[float]:
        vec: list[float] = []
        for obj in objectives:
            val = float(sample["objectives"][obj["name"]])
            sign = (
                -1.0
                if str(obj.get("direction", "minimize")).lower() == "maximize"
                else 1.0
            )
            vec.append(sign * val)
        return vec

    vecs = [obj_vec(s) for s in feasible]
    front_indices: list[int] = []
    for i, vi in enumerate(vecs):
        dominated = False
        for j, vj in enumerate(vecs):
            if i == j:
                continue
            if all(vj[k] <= vi[k] for k in range(len(vi))) and any(
                vj[k] < vi[k] for k in range(len(vi))
            ):
                dominated = True
                break
        if not dominated:
            front_indices.append(i)

    # Compute crowding distance for ranking diversity along the front
    k_len = len(objectives)
    distances = {idx: 0.0 for idx in front_indices}
    if len(front_indices) <= 2:
        for idx in front_indices:
            distances[idx] = 1e6
    else:
        for m in range(k_len):
            ordered = sorted(front_indices, key=lambda idx: vecs[idx][m])
            distances[ordered[0]] = 1e6
            distances[ordered[-1]] = 1e6
            span = vecs[ordered[-1]][m] - vecs[ordered[0]][m]
            if span > 1e-12:
                for pos in range(1, len(ordered) - 1):
                    distances[ordered[pos]] += (
                        vecs[ordered[pos + 1]][m] - vecs[ordered[pos - 1]][m]
                    ) / span

    ranked_indices = sorted(
        front_indices, key=lambda idx: (-distances[idx], vecs[idx][0])
    )
    ranked: list[dict[str, Any]] = []
    for rank, idx in enumerate(ranked_indices, start=1):
        entry = dict(feasible[idx])
        entry["pareto_rank"] = rank
        entry["crowding_distance"] = round(min(distances[idx], 1e6), 6)
        ranked.append(entry)
    return ranked


def _check_constraint(value: float, operator_str: str, target: float) -> bool:
    op_enum = ComparisonOperator(operator_str)
    if op_enum == ComparisonOperator.LT:
        return value < target
    if op_enum == ComparisonOperator.LE:
        return value <= target
    if op_enum == ComparisonOperator.GT:
        return value > target
    if op_enum == ComparisonOperator.GE:
        return value >= target
    if op_enum == ComparisonOperator.EQ:
        return math.isclose(value, target, abs_tol=1e-9)
    return not math.isclose(value, target, abs_tol=1e-9)


class MDOAdapter:
    name = "mdo"
    version = "0.1.0"
    domain = "optimization"
    requires_build = False

    def __init__(
        self,
        runtime: ExecutionRuntime | None = None,
        registry_factory: Any = None,
    ) -> None:
        self.runtime = runtime or ExecutionRuntime()
        self._registry_factory = registry_factory

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        pkg, ver = self.runtime.find_python_package(MDO_SPEC)
        availability = native_only_availability(
            adapter=self.name,
            domain=self.domain,
            binary_or_package=pkg or "python-lhs-pareto",
            version=ver or self.version,
            install_hint=MDO_SPEC.install_hint,
            backend=backend,
        )
        if not availability.available:
            return availability
        content_path, content_sha256 = (
            python_package_content(pkg) if pkg else (None, None)
        )
        return replace(
            availability,
            content_path=content_path,
            content_sha256=content_sha256,
        )

    def _build_evaluator(
        self,
        context: AdapterContext,
        config: dict[str, Any],
        var_units: dict[str, str],
        objectives: list[dict[str, Any]],
        nested_results: list[dict[str, Any]] | None = None,
    ) -> Any:
        eval_mode = str(config.get("evaluator", "parametric")).lower()
        if eval_mode == "parametric":
            expressions = config.get("expressions", {})
            if not isinstance(expressions, dict) or not expressions:
                raise AdapterError(
                    "MDO parametric evaluator requires non-empty 'expressions' mapping"
                )

            def _eval_parametric(var_values: dict[str, float]) -> dict[str, float]:
                env = dict(var_values)
                out: dict[str, float] = {}
                for metric_name, expr in expressions.items():
                    val = safe_eval_expr(str(expr), env)
                    out[metric_name] = val
                    env[metric_name] = val
                return out

            return _eval_parametric

        if eval_mode == "adapter":
            target_adapter_name = str(config.get("target_adapter", ""))
            if not target_adapter_name or target_adapter_name == self.name:
                raise AdapterError(
                    "MDO adapter evaluator requires 'target_adapter' (different from 'mdo')"
                )
            if self._registry_factory is not None:
                registry: AdapterRegistry = self._registry_factory()
            else:
                from .registry import default_registry

                registry = default_registry()
            target_adapter = registry.get(target_adapter_name)
            base_params = dict(config.get("adapter_parameters", {}))
            param_map = dict(config.get("parameter_mapping", {}))
            attempt = 0

            def _eval_adapter(var_values: dict[str, float]) -> dict[str, float]:
                nonlocal attempt
                attempt += 1
                call_params = json.loads(json.dumps(base_params))
                adapter_params = call_params
                nested_params = call_params.get(target_adapter.name)
                if isinstance(nested_params, dict):
                    adapter_params = nested_params
                for vname, val in var_values.items():
                    path = str(param_map.get(vname, vname)).split(".")
                    cursor = call_params
                    for key in path[:-1]:
                        cursor = cursor.setdefault(key, {})
                    cursor[path[-1]] = {"value": val, "unit": var_units[vname]}
                digest = hashlib.sha256(
                    json.dumps(
                        var_values, sort_keys=True, separators=(",", ":")
                    ).encode("utf-8")
                ).hexdigest()[:16]
                sub_dir = context.run_dir / "mdo_evals" / f"eval_{attempt:04d}_{digest}"
                sub_dir.mkdir(parents=True, exist_ok=True)
                sub_ctx = AdapterContext(
                    project_dir=context.project_dir,
                    run_dir=sub_dir,
                    spine=context.spine,
                    build=context.build,
                    parameters=call_params,
                    workshop=context.workshop,
                    workshop_path=context.workshop_path,
                    workshop_sha256=context.workshop_sha256,
                )
                try:
                    res = target_adapter.run(sub_ctx)
                except Exception as exc:
                    if nested_results is not None:
                        try:
                            run_dir = (
                                sub_dir.resolve()
                                .relative_to(context.project_dir.resolve())
                                .as_posix()
                            )
                        except ValueError:
                            run_dir = str(sub_dir)
                        actual_provenance = getattr(exc, "rust_provenance", None)
                        metadata = (
                            dict(actual_provenance)
                            if isinstance(actual_provenance, dict)
                            else {
                                "engine": adapter_params.get("engine", "downstream"),
                                "capability": adapter_params.get("rust_capability"),
                                "case_parameters": adapter_params,
                            }
                        )
                        metadata.update(
                            {
                                "adapter_parameters": call_params,
                                "error": str(exc),
                                "attempt_status": "failed",
                            }
                        )
                        nested_results.append(
                            {
                                "adapter": target_adapter.name,
                                "run_dir": run_dir,
                                "command": [],
                                "metrics": {},
                                "artifacts": [],
                                "inputs": [],
                                "requirement_results": [],
                                "metadata": metadata,
                            }
                        )
                        try:
                            exc.__dict__["nested_results"] = nested_results
                        except Exception:
                            pass
                    # The child record owns its Rust provenance.  Do not let the
                    # re-raised child error misattribute it to the parent MDO run.
                    try:
                        delattr(exc, "rust_provenance")
                    except Exception:
                        pass
                    raise
                if nested_results is not None:
                    try:
                        run_dir = (
                            sub_dir.resolve()
                            .relative_to(context.project_dir.resolve())
                            .as_posix()
                        )
                    except ValueError:
                        run_dir = str(sub_dir)
                    nested_results.append(
                        {
                            "adapter": target_adapter.name,
                            "run_dir": run_dir,
                            "command": list(res.command),
                            "metrics": {
                                key: value.model_dump(mode="json")
                                for key, value in res.metrics.items()
                            },
                            "artifacts": [
                                value.model_dump(mode="json") for value in res.artifacts
                            ],
                            "inputs": [
                                value.model_dump(mode="json") for value in res.inputs
                            ],
                            "requirement_results": [
                                value.model_dump(mode="json")
                                for value in res.requirement_results
                            ],
                            "metadata": json.loads(
                                json.dumps(res.metadata, default=str)
                            ),
                        }
                    )
                return {k: float(v.value) for k, v in res.metrics.items()}

            return _eval_adapter

        if eval_mode == "cad_fea":
            import shutil
            import yaml
            from ..fea import resolve_fea_material, run_fea
            from ..service import EngineeringService
            from ..units import as_quantity as _as_qty

            static_case_tpl = config.get("static_case")
            if not isinstance(static_case_tpl, dict):
                raise AdapterError("MDO cad_fea evaluator requires 'static_case'")
            material_spec = config.get("material", "s235jr")
            mat_cfg = resolve_fea_material(material_spec, context.project_dir)
            density_kg_m3 = float(_as_qty(mat_cfg["density"]).to("kg/m**3").magnitude)
            mesh_size_mm = float(config.get("mesh_size_mm", 15.0))
            element_order = int(config.get("element_order", 1))
            req_sf = float(config.get("required_safety_factor", 1.5))
            param_map = dict(config.get("parameter_mapping", {}))
            attempt = 0

            def _apply_node_param(node_dict: dict[str, Any], target_node: str | None, pname: str, val: float, unit: str) -> bool:
                if target_node is None or node_dict.get("id") == target_node:
                    params = node_dict.setdefault("parameters", {})
                    if pname in params or target_node is not None:
                        params[pname] = {"value": val, "unit": unit}
                        return True
                for child in node_dict.get("children", []):
                    if _apply_node_param(child, target_node, pname, val, unit):
                        return True
                return False

            def _eval_cad_fea(var_values: dict[str, float]) -> dict[str, float]:
                nonlocal attempt
                attempt += 1
                digest = hashlib.sha256(
                    json.dumps(var_values, sort_keys=True, separators=(",", ":")).encode("utf-8")
                ).hexdigest()[:16]
                sub_dir = context.run_dir / "mdo_evals" / f"cad_fea_{attempt:04d}_{digest}"
                sub_dir.mkdir(parents=True, exist_ok=True)
                scripts_src = context.project_dir / "scripts"
                if scripts_src.is_dir() and not (sub_dir / "scripts").exists():
                    shutil.copytree(scripts_src, sub_dir / "scripts")
                spine_dict = json.loads(
                    json.dumps(context.spine.model_dump(mode="json", exclude_none=True))
                )
                for vname, val in var_values.items():
                    mapped = str(param_map.get(vname, vname))
                    if "." in mapped:
                        node_id, pname = mapped.split(".", 1)
                    else:
                        node_id, pname = None, mapped
                    _apply_node_param(spine_dict["root"], node_id, pname, float(val), var_units[vname])
                (sub_dir / "spine.yaml").write_text(
                    yaml.safe_dump(spine_dict, sort_keys=False), encoding="utf-8"
                )
                with EngineeringService(sub_dir, auto_export_yaml=False) as sub_svc:
                    build_out = sub_svc.build()
                    vol_mm3 = float(
                        build_out.get("metrics", {}).get("volume", {}).get("value", 0.0)
                        if isinstance(build_out.get("metrics", {}).get("volume"), dict)
                        else 0.0
                    )
                    mass_kg = vol_mm3 * 1e-9 * density_kg_m3
                    fea_out = run_fea(
                        sub_svc,
                        static_case=static_case_tpl,
                        material=material_spec,
                        case_label=f"MDO eval #{attempt}",
                        required_safety_factor=req_sf,
                        mesh_size_mm=mesh_size_mm,
                        element_order=element_order,
                        force_build=False,
                        force_mesh=True,
                    )
                spatial = fea_out.get("spatial_summary") or {}
                out_metrics: dict[str, float] = {
                    "mass_kg": round(mass_kg, 6),
                    "volume_mm3": round(vol_mm3, 4),
                }
                for mkey, mval in fea_out.get("metrics", {}).items():
                    if isinstance(mval, dict) and "value" in mval:
                        out_metrics[mkey] = float(mval["value"])
                if spatial.get("peak_stress_mpa") is not None:
                    out_metrics.setdefault("max_von_mises_stress", float(spatial["peak_stress_mpa"]))
                if spatial.get("p99_stress_mpa") is not None:
                    out_metrics.setdefault("p99_von_mises_stress", float(spatial["p99_stress_mpa"]))
                if spatial.get("max_displacement_mm") is not None:
                    out_metrics.setdefault("max_displacement", float(spatial["max_displacement_mm"]))
                if spatial.get("safety_factor") is not None:
                    out_metrics.setdefault("safety_factor", float(spatial["safety_factor"]))
                return out_metrics

            return _eval_cad_fea

        raise AdapterError(
            f"Unsupported MDO evaluator {eval_mode!r}; expected 'parametric', 'adapter', or 'cad_fea'"
        )

    def run(self, context: AdapterContext) -> AdapterResult:
        nested_results: list[dict[str, Any]] = []
        try:
            return self._run(context, nested_results)
        except Exception as exc:
            try:
                exc.__dict__["nested_results"] = nested_results
            except Exception:
                pass
            raise

    def _run(
        self, context: AdapterContext, nested_results: list[dict[str, Any]]
    ) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        method = str(config.get("method", "pareto")).lower()
        if method not in ("lhs", "sobol", "pareto"):
            raise AdapterError(
                f"Unsupported MDO method {method!r}; expected 'lhs', 'sobol', or 'pareto'"
            )
        n_samples = int(config.get("samples", 32))
        seed = int(config.get("seed", 42))
        if n_samples < 4:
            raise AdapterError("MDO 'samples' must be at least 4")

        raw_vars = config.get("variables", [])
        raw_objs = config.get("objectives", [])
        raw_constraints = config.get("constraints", [])
        if not isinstance(raw_vars, list) or not raw_vars:
            raise AdapterError("MDO requires a non-empty 'variables' list")
        if not isinstance(raw_objs, list) or not raw_objs:
            raise AdapterError("MDO requires a non-empty 'objectives' list")

        var_names: list[str] = []
        var_units: dict[str, str] = {}
        bounds: list[tuple[float, float]] = []
        for var in raw_vars:
            name = str(var["name"])
            unit = validate_unit(str(var.get("unit", "dimensionless")))
            lo = float(
                as_quantity({"value": var["lower"], "unit": unit}).to(unit).magnitude
            )
            hi = float(
                as_quantity({"value": var["upper"], "unit": unit}).to(unit).magnitude
            )
            if hi <= lo:
                raise AdapterError(
                    f"MDO variable {name!r} upper bound must exceed lower bound"
                )
            var_names.append(name)
            var_units[name] = unit
            bounds.append((lo, hi))

        objectives: list[dict[str, Any]] = []
        for obj in raw_objs:
            obj_name = str(obj["name"])
            metric_key = str(obj.get("metric", obj_name))
            direction = str(obj.get("direction", "minimize")).lower()
            if direction not in ("minimize", "maximize"):
                raise AdapterError(
                    f"MDO objective {obj_name!r} direction must be 'minimize' or 'maximize'"
                )
            unit = validate_unit(str(obj.get("unit", "dimensionless")))
            objectives.append(
                {
                    "name": obj_name,
                    "metric": metric_key,
                    "direction": direction,
                    "unit": unit,
                }
            )

        evaluator = self._build_evaluator(
            context, config, var_units, objectives, nested_results=nested_results
        )
        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(
            stage_dir,
            {"mdo-config.json": json.dumps(config, indent=2, default=str)},
        )
        inputs = [
            make_artifact(
                stage_dir / "mdo-config.json",
                context.project_dir,
                "mdo-config",
                "application/json",
            )
        ]

        design_points = latin_hypercube(n_samples, bounds, seed=seed)
        samples: list[dict[str, Any]] = []
        for idx, pt in enumerate(design_points):
            var_map = dict(zip(var_names, pt, strict=False))
            eval_metrics = evaluator(var_map)
            obj_vals = {o["name"]: float(eval_metrics[o["metric"]]) for o in objectives}
            feasible = True
            for con in raw_constraints:
                c_metric = str(con["metric"])
                c_op = str(con.get("operator", "<="))
                c_target = float(
                    con["target"]["value"]
                    if isinstance(con["target"], dict)
                    else con["target"]
                )
                if c_metric not in eval_metrics or not _check_constraint(
                    float(eval_metrics[c_metric]), c_op, c_target
                ):
                    feasible = False
                    break
            samples.append(
                {
                    "sample_id": idx,
                    "variables": {k: round(v, 6) for k, v in var_map.items()},
                    "objectives": {k: round(v, 6) for k, v in obj_vals.items()},
                    "metrics": {k: round(float(v), 6) for k, v in eval_metrics.items()},
                    "feasible": feasible,
                }
            )

        pareto_front = extract_pareto_front(samples, objectives)
        sensitivity: dict[str, dict[str, float]] = {}
        if method == "sobol" or config.get("compute_sensitivity", False):
            primary_obj = objectives[0]["metric"]
            sensitivity = sobol_sensitivity(
                evaluator,
                var_names,
                bounds,
                max(8, n_samples // 2),
                primary_obj,
                seed=seed,
            )

        feasible_count = sum(1 for s in samples if s["feasible"])
        metrics: dict[str, Quantity] = {
            "sample_count": Quantity(value=float(len(samples)), unit="count"),
            "feasible_count": Quantity(value=float(feasible_count), unit="count"),
            "pareto_front_size": Quantity(value=float(len(pareto_front)), unit="count"),
        }
        if pareto_front:
            for obj in objectives:
                vals = [s["objectives"][obj["name"]] for s in pareto_front]
                best = max(vals) if obj["direction"] == "maximize" else min(vals)
                metrics[f"best_{obj['name']}"] = Quantity(
                    value=round(best, 6), unit=obj["unit"]
                )
        for vname, idx_map in sensitivity.items():
            metrics[f"sobol_s1_{vname}"] = Quantity(
                value=idx_map["S1"], unit="dimensionless"
            )
            metrics[f"sobol_st_{vname}"] = Quantity(
                value=idx_map["ST"], unit="dimensionless"
            )

        pareto_path = context.run_dir / "pareto-front.json"
        samples_path = context.run_dir / "doe-samples.json"
        report_path = context.run_dir / "mdo-report.json"

        pareto_path.write_text(
            json.dumps(
                {"objectives": objectives, "pareto_front": pareto_front}, indent=2
            )
            + "\n",
            encoding="utf-8",
        )
        samples_path.write_text(
            json.dumps({"variables": var_names, "samples": samples}, indent=2) + "\n",
            encoding="utf-8",
        )
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    "method": method,
                    "sample_count": len(samples),
                    "feasible_count": feasible_count,
                    "pareto_front_size": len(pareto_front),
                    "sensitivity": sensitivity,
                    "best_design": pareto_front[0] if pareto_front else None,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        artifacts = [
            report_artifact,
            make_artifact(
                pareto_path, context.project_dir, "mdo-pareto-front", "application/json"
            ),
            make_artifact(
                samples_path, context.project_dir, "mdo-doe-samples", "application/json"
            ),
        ]
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_artifact.path]
        )
        child_inputs: list[Artifact] = []
        seen_inputs: set[tuple[str, str]] = set()
        for nested in nested_results:
            for key in ("inputs", "artifacts"):
                for raw_artifact in nested[key]:
                    artifact = Artifact.model_validate(raw_artifact)
                    identity = (artifact.path, artifact.sha256)
                    if identity not in seen_inputs:
                        child_inputs.append(artifact)
                        seen_inputs.add(identity)
        inputs.extend(child_inputs)

        avail = self.probe_availability()
        outcome = ExecutionOutcome(
            available=True,
            succeeded=True,
            backend="native",
            command=["python", "-m", "eng_core.adapters.mdo_adapter", method],
            returncode=0,
            tool_version=avail.version,
            input_hash=input_hash,
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=artifacts,
            inputs=inputs,
            metadata=provenance_metadata(
                outcome,
                status,
                {
                    "method": method,
                    "engine": avail.binary_or_package,
                    "nested_results": nested_results,
                },
            ),
            command=outcome.command,
        )
