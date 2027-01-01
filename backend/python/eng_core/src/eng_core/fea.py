"""High-level declarative FEA orchestration: material resolution, CAD->Mesh->Solve caching, preflight, sweeps, and mesh convergence."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .adapters.base import AdapterError
from .adapters.calculix_adapter import slugify_case_key
from .adapters.calculix_mesh import (
    build_static_case,
    parse_explicit_node_sets,
    parse_gmsh_msh2_ascii,
    preflight_static_case,
)
from .materials import (
    load_materials_catalog,
    load_repo_materials_catalog,
    normalize_material_key,
)

if TYPE_CHECKING:
    from .service import EngineeringService

# Standard structural engineering fallbacks when a material alias isn't in materials.yaml
_BUILTIN_STRUCTURAL_MATERIALS: dict[str, dict[str, Any]] = {
    "astm-a36": {
        "name": "ASTM A36 Structural Carbon Steel",
        "aliases": ("a36", "steel-a36", "astm a36", "mild steel", "structural steel", "steel"),
        "youngs_modulus_mpa": 200000.0,
        "poissons_ratio": 0.26,
        "density_kg_m3": 7850.0,
        "yield_strength_mpa": 250.0,
        "thermal_conductivity_w_m_k": 51.9,
    },
    "astm-a500-b": {
        "name": "ASTM A500 Grade B Structural Tubing Steel",
        "aliases": ("a500", "a500-b", "a500b", "astm a500", "astm a500 grade b", "hss-steel"),
        "youngs_modulus_mpa": 200000.0,
        "poissons_ratio": 0.30,
        "density_kg_m3": 7850.0,
        "yield_strength_mpa": 317.0,
        "thermal_conductivity_w_m_k": 50.0,
    },
    "s355jr": {
        "name": "EN 10025 S355JR Structural Steel",
        "aliases": ("s355", "s355jr", "carbon-steel-s355jr"),
        "youngs_modulus_mpa": 210000.0,
        "poissons_ratio": 0.30,
        "density_kg_m3": 7850.0,
        "yield_strength_mpa": 355.0,
        "thermal_conductivity_w_m_k": 50.0,
    },
    "s235jr": {
        "name": "EN 10025 S235JR Structural Carbon Steel",
        "aliases": ("s235", "s235jr", "carbon-steel-s235jr"),
        "youngs_modulus_mpa": 210000.0,
        "poissons_ratio": 0.30,
        "density_kg_m3": 7850.0,
        "yield_strength_mpa": 235.0,
        "thermal_conductivity_w_m_k": 50.0,
    },
    "aluminum-6061-t6": {
        "name": "Aluminum 6061-T6",
        "aliases": ("6061", "6061-t6", "al-6061", "al-6061-t6", "aluminum"),
        "youngs_modulus_mpa": 68900.0,
        "poissons_ratio": 0.33,
        "density_kg_m3": 2700.0,
        "yield_strength_mpa": 276.0,
        "thermal_conductivity_w_m_k": 167.0,
    },
    "aluminum-7075-t6": {
        "name": "Aluminum 7075-T6",
        "aliases": ("7075", "7075-t6", "al-7075", "al-7075-t6"),
        "youngs_modulus_mpa": 71700.0,
        "poissons_ratio": 0.33,
        "density_kg_m3": 2810.0,
        "yield_strength_mpa": 503.0,
        "thermal_conductivity_w_m_k": 130.0,
    },
}


def _qty_value(prop: Any, target_unit: str) -> float | None:
    if prop is None:
        return None
    from .units import as_quantity

    try:
        if hasattr(prop, "value") and hasattr(prop, "unit"):
            return float(as_quantity({"value": prop.value, "unit": prop.unit}).to(target_unit).magnitude)
        if isinstance(prop, dict) and "value" in prop and "unit" in prop:
            return float(as_quantity(prop).to(target_unit).magnitude)
    except Exception:
        return None
    return None


def resolve_fea_material(
    material: str | dict[str, Any] | None = None,
    project_dir: Path | None = None,
) -> dict[str, Any]:
    """Resolve a material name or dict into CalculiX-ready elastic/strength properties."""
    if isinstance(material, dict):
        return {
            "material_name": str(material.get("name") or material.get("material_name") or "Custom Material"),
            "youngs_modulus": material.get("youngs_modulus", {"value": 210.0, "unit": "GPa"}),
            "poissons_ratio": float(material.get("poissons_ratio", 0.3)),
            "density": material.get("density", {"value": 7850.0, "unit": "kg/m**3"}),
            "yield_strength": material.get("yield_strength", {"value": 250.0, "unit": "MPa"}),
            "thermal_conductivity": material.get("thermal_conductivity", {"value": 50.0, "unit": "W/(m*K)"}),
        }

    key = normalize_material_key(material or "s235jr")

    # 1. Try project materials.yaml then repo materials.yaml
    catalogs = []
    if project_dir is not None:
        proj_mat = project_dir / "materials.yaml"
        if proj_mat.is_file():
            try:
                catalogs.append(load_materials_catalog(proj_mat))
            except Exception:
                pass
    try:
        catalogs.append(load_repo_materials_catalog())
    except Exception:
        pass

    for catalog in catalogs:
        for entry in catalog.materials:
            candidates = {
                normalize_material_key(entry.id),
                normalize_material_key(entry.name),
                *(normalize_material_key(a) for a in entry.aliases),
            }
            if key in candidates:
                props = entry.properties
                e_mpa = _qty_value(props.get("youngs_modulus"), "MPa")
                rho = _qty_value(props.get("density"), "kg/m**3")
                sy = _qty_value(props.get("tensile_yield_strength"), "MPa") or _qty_value(
                    props.get("tensile_strength"), "MPa"
                )
                k_val = _qty_value(props.get("thermal_conductivity"), "W/(m*K)")
                nu = 0.33 if "aluminum" in entry.id or "aluminium" in entry.id else 0.30
                if e_mpa is not None:
                    return {
                        "material_name": entry.name,
                        "youngs_modulus": {"value": round(e_mpa, 4), "unit": "MPa"},
                        "poissons_ratio": nu,
                        "density": {"value": round(rho or 7850.0, 4), "unit": "kg/m**3"},
                        "yield_strength": {"value": round(sy or 250.0, 4), "unit": "MPa"},
                        "thermal_conductivity": {"value": round(k_val or 50.0, 4), "unit": "W/(m*K)"},
                    }

    # 2. Try built-in structural fallbacks
    for mat_id, spec in _BUILTIN_STRUCTURAL_MATERIALS.items():
        candidates = {
            normalize_material_key(mat_id),
            normalize_material_key(spec["name"]),
            *(normalize_material_key(a) for a in spec["aliases"]),
        }
        if key in candidates:
            return {
                "material_name": spec["name"],
                "youngs_modulus": {"value": spec["youngs_modulus_mpa"], "unit": "MPa"},
                "poissons_ratio": spec["poissons_ratio"],
                "density": {"value": spec["density_kg_m3"], "unit": "kg/m**3"},
                "yield_strength": {"value": spec["yield_strength_mpa"], "unit": "MPa"},
                "thermal_conductivity": {"value": spec["thermal_conductivity_w_m_k"], "unit": "W/(m*K)"},
            }

    raise AdapterError(
        f"Unknown FEA material {material!r}. Use a catalog ID (e.g. 's235jr', 'astm-a36', "
        "'astm-a500-b', 's355jr', 'aluminum-6061-t6', 'stainless-304') or pass explicit property dict."
    )


def _find_latest_run_artifact(
    project_dir: Path,
    adapter: str,
    role: str,
    *,
    match_predicate: Any = None,
) -> tuple[str, dict[str, Any]] | None:
    runs_dir = project_dir / "runs"
    if not runs_dir.is_dir():
        return None
    candidates = sorted(runs_dir.iterdir(), reverse=True)
    for run_dir in candidates:
        manifest_path = run_dir / "run.json"
        if not manifest_path.is_file():
            continue
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if manifest.get("status") != "succeeded":
            continue
        if manifest.get("adapter") != adapter:
            continue
        if match_predicate is not None and not match_predicate(manifest):
            continue
        for out in manifest.get("outputs", []):
            if out.get("role") == role:
                art_path = project_dir / str(out.get("path", ""))
                if art_path.is_file():
                    return str(manifest["run_id"]), out
    return None


_STANDARD_GRAVITY_M_S2 = 9.80665

_DROP_LOAD_META_KEYS = frozenset({
    "drop_height_mm",
    "delta_structure_mm",
    "structure_stiffness_n_per_mm",
    "impactor_stiffness_n_per_mm",
    "contact_compliance_mm",
})


def compute_drop_impact_load(
    mass_kg: float,
    drop_height_mm: float,
    structure_stiffness_n_per_mm: float | None = None,
    delta_structure_mm: float | None = None,
    impactor_stiffness_n_per_mm: float | None = None,
    contact_compliance_mm: float = 1.5,
) -> dict[str, float]:
    """Compute equivalent static drop-impact mass/force via series compliance energy balance.

    delta_st = delta_structure + delta_impactor + contact_compliance
    DLF = 1 + sqrt(1 + 2 * drop_height_mm / delta_st)
    equivalent_mass_kg = mass_kg * DLF
    """
    m = float(mass_kg)
    h = float(drop_height_mm)
    if not math.isfinite(m) or m <= 0:
        raise ValueError(f"mass_kg must be finite and positive, got {mass_kg!r}")
    if not math.isfinite(h) or h < 0:
        raise ValueError(f"drop_height_mm must be finite and >= 0, got {drop_height_mm!r}")

    static_force_n = m * _STANDARD_GRAVITY_M_S2

    if delta_structure_mm is not None:
        delta_structure = float(delta_structure_mm)
        if not math.isfinite(delta_structure) or delta_structure < 0:
            raise ValueError(
                f"delta_structure_mm must be finite and >= 0, got {delta_structure_mm!r}"
            )
    elif structure_stiffness_n_per_mm is not None:
        k_struct = float(structure_stiffness_n_per_mm)
        if not math.isfinite(k_struct) or k_struct <= 0:
            raise ValueError(
                f"structure_stiffness_n_per_mm must be finite and positive, got {structure_stiffness_n_per_mm!r}"
            )
        delta_structure = static_force_n / k_struct
    else:
        delta_structure = 0.0

    if impactor_stiffness_n_per_mm is not None:
        k_imp = float(impactor_stiffness_n_per_mm)
        if not math.isfinite(k_imp) or k_imp <= 0:
            raise ValueError(
                f"impactor_stiffness_n_per_mm must be finite and positive, got {impactor_stiffness_n_per_mm!r}"
            )
        delta_impactor = static_force_n / k_imp
    else:
        delta_impactor = 0.0

    contact_comp = float(contact_compliance_mm)
    if not math.isfinite(contact_comp) or contact_comp < 0:
        raise ValueError(
            f"contact_compliance_mm must be finite and >= 0, got {contact_compliance_mm!r}"
        )

    delta_st = delta_structure + delta_impactor + contact_comp
    if delta_st <= 0:
        raise ValueError(
            "Total static compliance delta_st must be positive; supply delta_structure_mm, "
            "structure_stiffness_n_per_mm, impactor_stiffness_n_per_mm, or contact_compliance_mm > 0"
        )

    dlf = 1.0 + math.sqrt(1.0 + 2.0 * h / delta_st)
    equivalent_mass_kg = m * dlf
    equivalent_force_n = static_force_n * dlf

    return {
        "mass_kg": m,
        "drop_height_mm": h,
        "static_force_n": round(static_force_n, 4),
        "delta_structure_mm": round(delta_structure, 6),
        "delta_impactor_mm": round(delta_impactor, 6),
        "contact_compliance_mm": round(contact_comp, 6),
        "delta_st_mm": round(delta_st, 6),
        "dlf": round(dlf, 6),
        "equivalent_mass_kg": round(equivalent_mass_kg, 4),
        "equivalent_force_n": round(equivalent_force_n, 4),
    }


def _ensure_step_and_mesh(
    svc: EngineeringService,
    *,
    step_file: str | None = None,
    mesh_size_mm: float = 15.0,
    element_order: int = 1,
    parts: list[str] | None = None,
    force_build: bool = False,
    force_mesh: bool = False,
    backend: str = "auto",
) -> tuple[str | None, str, dict[str, Any], Path]:
    """Ensure a valid STEP build and Gmsh MSH2 mesh exist, reusing cached runs when unchanged."""
    build_run_id: str | None = None
    step_ref: dict[str, Any] | None = None

    if step_file is None:
        if not force_build:
            cached_build = _find_latest_run_artifact(svc.project_dir, "cad_build", "step-ap242")
            if cached_build is not None:
                build_run_id, step_art = cached_build
                step_ref = {"run_id": build_run_id, "sha256": step_art["sha256"]}
        if step_ref is None:
            build_out = svc.build()
            build_run_id = str(build_out["run_id"])
            step_arts = [
                a for a in build_out.get("artifacts", []) if a.get("role") == "step-ap242"
            ]
            if not step_arts:
                raise AdapterError("CAD build did not produce a step-ap242 artifact for FEA meshing")
            step_ref = {"run_id": build_run_id, "sha256": step_arts[0]["sha256"]}

    normalized_parts = (
        [str(p).strip() for p in parts if str(p).strip()]
        if parts is not None
        else None
    ) or None
    mesh_params: dict[str, Any] = {
        "mesh_size": {"value": float(mesh_size_mm), "unit": "mm"},
        "min_mesh_size": {"value": max(0.5, float(mesh_size_mm) * 0.4), "unit": "mm"},
        "max_mesh_size": {"value": float(mesh_size_mm) * 1.6, "unit": "mm"},
        "element_order": int(element_order),
        "output_formats": ["msh"],
        "union_solids": True,
    }
    if normalized_parts is not None:
        mesh_params["parts"] = normalized_parts
    if step_file is not None:
        mesh_params["input_file"] = step_file
    elif step_ref is not None:
        mesh_params["input_artifact"] = step_ref

    if not force_mesh and not force_build:
        def _mesh_matches(manifest: dict[str, Any]) -> bool:
            meta = manifest.get("metadata", {})
            if int(meta.get("element_order", 1)) != int(element_order):
                return False
            if not math.isclose(float(meta.get("mesh_size_mm", -1.0)), float(mesh_size_mm), rel_tol=1e-3):
                return False
            if meta.get("parts") != normalized_parts:
                return False
            if step_ref is not None:
                inputs = manifest.get("inputs", [])
                return any(inp.get("sha256") == step_ref["sha256"] for inp in inputs)
            if step_file is not None:
                inputs = manifest.get("inputs", [])
                return any(str(inp.get("path", "")).endswith(step_file) for inp in inputs)
            return False

        cached_mesh = _find_latest_run_artifact(
            svc.project_dir, "meshing", "mesh-msh", match_predicate=_mesh_matches
        )
        if cached_mesh is not None:
            mesh_run_id, mesh_art = cached_mesh
            mesh_ref = {"run_id": mesh_run_id, "sha256": mesh_art["sha256"]}
            return build_run_id, mesh_run_id, mesh_ref, svc.project_dir / str(mesh_art["path"])

    mesh_out = svc.run(
        "meshing",
        backend=backend,
        parameters=mesh_params,
        force_build=False,
    )
    mesh_run_id = str(mesh_out["run_id"])
    mesh_arts = [a for a in mesh_out.get("artifacts", []) if a.get("role") == "mesh-msh"]
    if not mesh_arts:
        raise AdapterError("Gmsh meshing did not produce a mesh-msh artifact")
    mesh_art = mesh_arts[0]
    mesh_ref = {"run_id": mesh_run_id, "sha256": mesh_art["sha256"]}
    return build_run_id, mesh_run_id, mesh_ref, svc.project_dir / str(mesh_art["path"])


def preflight_fea(
    svc: EngineeringService,
    *,
    static_case: dict[str, Any],
    step_file: str | None = None,
    mesh_size_mm: float = 15.0,
    element_order: int = 1,
    parts: list[str] | None = None,
    force_build: bool = False,
    force_mesh: bool = False,
    backend: str = "auto",
) -> dict[str, Any]:
    """Build/mesh (with caching) and validate selectors, connectivity, and DOFs before running ccx."""
    build_run_id, mesh_run_id, mesh_ref, mesh_path = _ensure_step_and_mesh(
        svc,
        step_file=step_file,
        mesh_size_mm=mesh_size_mm,
        element_order=element_order,
        parts=parts,
        force_build=force_build,
        force_mesh=force_mesh,
        backend=backend,
    )
    mesh = parse_gmsh_msh2_ascii(mesh_path.read_text(encoding="utf-8"))
    case = build_static_case(mesh, static_case, parse_explicit_node_sets(mesh, None))
    report = preflight_static_case(mesh, case)
    return {
        "build_run_id": build_run_id,
        "mesh_run_id": mesh_run_id,
        "mesh_artifact": mesh_ref,
        "preflight": report,
    }


def run_fea(
    svc: EngineeringService,
    *,
    static_case: dict[str, Any],
    material: str | dict[str, Any] = "s235jr",
    analysis_type: str = "static",
    case_label: str | None = None,
    required_safety_factor: float = 1.5,
    step_file: str | None = None,
    mesh_size_mm: float = 15.0,
    element_order: int = 1,
    parts: list[str] | None = None,
    featured: bool = True,
    case_key: str | None = None,
    force_build: bool = False,
    force_mesh: bool = False,
    check_convergence: bool = False,
    num_modes: int = 5,
    backend: str = "auto",
) -> dict[str, Any]:
    """One-shot declarative FEA: CAD build -> Gmsh mesh -> preflight -> CalculiX solve -> fea-field.json."""
    mat_cfg = resolve_fea_material(material, svc.project_dir)
    build_run_id, mesh_run_id, mesh_ref, _ = _ensure_step_and_mesh(
        svc,
        step_file=step_file,
        mesh_size_mm=mesh_size_mm,
        element_order=element_order,
        parts=parts,
        force_build=force_build,
        force_mesh=force_mesh,
        backend=backend,
    )

    working_case: dict[str, Any] = json.loads(json.dumps(static_case))
    drop_impact_entries: list[dict[str, Any]] = []
    raw_loads = working_case.get("loads")
    if isinstance(raw_loads, list):
        for load in raw_loads:
            if not isinstance(load, dict):
                continue
            raw_drop_h = load.get("drop_height_mm")
            if raw_drop_h is None or float(raw_drop_h) <= 0:
                continue
            drop_h = float(raw_drop_h)
            if "mass_kg" in load and load["mass_kg"] is not None:
                mass_kg = float(load["mass_kg"])
            else:
                raise AdapterError(
                    "Drop impact load with drop_height_mm requires 'mass_kg'"
                )
            delta_struct = load.get("delta_structure_mm")
            k_struct = load.get("structure_stiffness_n_per_mm")
            k_impactor = load.get("impactor_stiffness_n_per_mm")
            contact_comp = float(load.get("contact_compliance_mm", 1.5))
            calibration_run_id: str | None = None

            if delta_struct is None and k_struct is None:
                cal_load = {
                    k: v for k, v in load.items() if k not in _DROP_LOAD_META_KEYS
                }
                cal_case = json.loads(json.dumps(working_case))
                cal_case["loads"] = [cal_load]
                cal_params: dict[str, Any] = {
                    **mat_cfg,
                    "analysis_type": "static",
                    "mesh_artifact": mesh_ref,
                    "static_case": cal_case,
                    "required_safety_factor": float(required_safety_factor),
                    "preflight_strict": True,
                    "featured": False,
                    "case_label": f"{case_label or 'Drop'} (1g stiffness calibration)",
                    "case_key": f"{slugify_case_key(case_key or case_label)}-calibration",
                }
                cal_res = svc.run(
                    "structural_analysis",
                    backend=backend,
                    parameters=cal_params,
                    force_build=False,
                )
                calibration_run_id = str(cal_res["run_id"])
                cal_spatial = cal_res.get("metadata", {}).get("spatial_summary") or {}
                if cal_spatial.get("max_displacement_mm") is not None:
                    delta_struct = float(cal_spatial["max_displacement_mm"])
                else:
                    disp_metric = cal_res.get("metrics", {}).get("max_displacement")
                    if isinstance(disp_metric, dict) and disp_metric.get("value") is not None:
                        delta_struct = float(disp_metric["value"])
                    else:
                        delta_struct = 0.0

            impact = compute_drop_impact_load(
                mass_kg=mass_kg,
                drop_height_mm=drop_h,
                structure_stiffness_n_per_mm=float(k_struct) if k_struct is not None else None,
                delta_structure_mm=float(delta_struct) if delta_struct is not None else None,
                impactor_stiffness_n_per_mm=float(k_impactor) if k_impactor is not None else None,
                contact_compliance_mm=contact_comp,
            )
            for meta_key in _DROP_LOAD_META_KEYS:
                load.pop(meta_key, None)
            load.pop("total_force", None)
            load.pop("total_force_n", None)
            load["mass_kg"] = impact["equivalent_mass_kg"]
            load["label"] = (
                f"{mass_kg:g} kg drop from {drop_h:g} mm ({impact['dlf']:.1f}x impact)"
            )
            entry: dict[str, Any] = {
                "node_set": load.get("node_set"),
                **impact,
                "label": load["label"],
            }
            if calibration_run_id is not None:
                entry["calibration_run_id"] = calibration_run_id
            drop_impact_entries.append(entry)

    resolved_case_key = (
        str(case_key).strip()
        if isinstance(case_key, str) and case_key.strip()
        else slugify_case_key(case_label)
    )
    fea_params: dict[str, Any] = {
        **mat_cfg,
        "analysis_type": analysis_type,
        "mesh_artifact": mesh_ref,
        "static_case": working_case,
        "required_safety_factor": float(required_safety_factor),
        "preflight_strict": True,
        "num_modes": int(num_modes),
        "featured": bool(featured),
        "case_key": resolved_case_key,
    }
    if case_label:
        fea_params["case_label"] = case_label

    res = svc.run(
        "structural_analysis",
        backend=backend,
        parameters=fea_params,
        force_build=False,
    )
    out: dict[str, Any] = {
        "build_run_id": build_run_id,
        "mesh_run_id": mesh_run_id,
        "fea_run_id": res["run_id"],
        "status": res["status"],
        "material": mat_cfg["material_name"],
        "featured": bool(featured),
        "case_key": resolved_case_key,
        "metrics": res.get("metrics", {}),
        "spatial_summary": res.get("metadata", {}).get("spatial_summary"),
        "preflight": res.get("metadata", {}).get("preflight"),
        "artifacts": res.get("artifacts", []),
    }
    if drop_impact_entries:
        out["drop_impact_summary"] = {
            **drop_impact_entries[0],
            "loads": drop_impact_entries,
        }

    if check_convergence and analysis_type == "static":
        fine_size = max(1.0, round(float(mesh_size_mm) * 0.65, 3))
        _, fine_mesh_run_id, fine_mesh_ref, _ = _ensure_step_and_mesh(
            svc,
            step_file=step_file,
            mesh_size_mm=fine_size,
            element_order=element_order,
            parts=parts,
            force_build=False,
            force_mesh=False,
            backend=backend,
        )
        fine_params = dict(fea_params)
        fine_params["mesh_artifact"] = fine_mesh_ref
        fine_params["case_label"] = f"{case_label or 'Static FEA'} (refined {fine_size:g}mm)"
        fine_params["featured"] = False
        fine_params["case_key"] = f"{resolved_case_key}-refined"
        fine_res = svc.run(
            "structural_analysis",
            backend=backend,
            parameters=fine_params,
            force_build=False,
        )
        c_sum = out.get("spatial_summary") or {}
        f_sum = fine_res.get("metadata", {}).get("spatial_summary") or {}
        c_vm = float(c_sum.get("p99_stress_mpa") or c_sum.get("peak_stress_mpa") or 0.0)
        f_vm = float(f_sum.get("p99_stress_mpa") or f_sum.get("peak_stress_mpa") or 0.0)
        c_disp = float(c_sum.get("max_displacement_mm") or 0.0)
        f_disp = float(f_sum.get("max_displacement_mm") or 0.0)
        stress_delta = abs(f_vm - c_vm) / max(abs(f_vm), 1e-9) * 100.0
        disp_delta = abs(f_disp - c_disp) / max(abs(f_disp), 1e-9) * 100.0
        out["convergence"] = {
            "coarse_mesh_mm": mesh_size_mm,
            "fine_mesh_mm": fine_size,
            "fine_mesh_run_id": fine_mesh_run_id,
            "fine_fea_run_id": fine_res["run_id"],
            "coarse_p99_mpa": round(c_vm, 4),
            "fine_p99_mpa": round(f_vm, 4),
            "stress_delta_pct": round(stress_delta, 2),
            "coarse_disp_mm": round(c_disp, 6),
            "fine_disp_mm": round(f_disp, 6),
            "disp_delta_pct": round(disp_delta, 2),
            "converged": stress_delta <= 10.0 and disp_delta <= 5.0,
        }

    return out


def run_fea_sweep(
    svc: EngineeringService,
    *,
    base_static_case: dict[str, Any],
    cases: list[dict[str, Any]],
    material: str | dict[str, Any] = "s235jr",
    required_safety_factor: float = 1.5,
    step_file: str | None = None,
    mesh_size_mm: float = 15.0,
    element_order: int = 1,
    parts: list[str] | None = None,
    featured: bool = True,
    case_key: str | None = None,
    force_build: bool = False,
    force_mesh: bool = False,
    backend: str = "auto",
) -> dict[str, Any]:
    """Run multiple FEA load cases over a single cached CAD build & mesh."""
    if not cases:
        raise AdapterError("run_fea_sweep requires a non-empty 'cases' list")
    mat_cfg = resolve_fea_material(material, svc.project_dir)
    build_run_id, mesh_run_id, mesh_ref, _ = _ensure_step_and_mesh(
        svc,
        step_file=step_file,
        mesh_size_mm=mesh_size_mm,
        element_order=element_order,
        parts=parts,
        force_build=force_build,
        force_mesh=force_mesh,
        backend=backend,
    )

    results: list[dict[str, Any]] = []
    for idx, case_spec in enumerate(cases):
        label = str(case_spec.get("label") or case_spec.get("name") or f"Case {idx + 1}")
        analysis_type = str(case_spec.get("analysis_type", "static")).lower()
        req_sf = float(case_spec.get("required_safety_factor", required_safety_factor))
        merged_case = json.loads(json.dumps(base_static_case))
        if "node_sets" in case_spec:
            merged_case["node_sets"] = {**merged_case.get("node_sets", {}), **case_spec["node_sets"]}
        if "constraints" in case_spec:
            merged_case["constraints"] = case_spec["constraints"]
        if "loads" in case_spec:
            merged_case["loads"] = case_spec["loads"]
        if "gravity" in case_spec:
            merged_case["gravity"] = case_spec["gravity"]

        case_featured = bool(case_spec.get("featured", featured))
        raw_item_key = case_spec.get("case_key")
        if isinstance(raw_item_key, str) and raw_item_key.strip():
            item_case_key = raw_item_key.strip()
        elif isinstance(case_key, str) and case_key.strip():
            item_case_key = f"{case_key.strip()}-{slugify_case_key(label)}"
        else:
            item_case_key = slugify_case_key(label)

        fea_params: dict[str, Any] = {
            **mat_cfg,
            "analysis_type": analysis_type,
            "mesh_artifact": mesh_ref,
            "static_case": merged_case,
            "required_safety_factor": req_sf,
            "case_label": label,
            "featured": case_featured,
            "case_key": item_case_key,
            "preflight_strict": True,
        }
        if "num_modes" in case_spec:
            fea_params["num_modes"] = int(case_spec["num_modes"])

        res = svc.run(
            "structural_analysis",
            backend=backend,
            parameters=fea_params,
            force_build=False,
        )
        spatial = res.get("metadata", {}).get("spatial_summary") or {}
        results.append(
            {
                "label": label,
                "case_key": item_case_key,
                "featured": case_featured,
                "analysis_type": analysis_type,
                "fea_run_id": res["run_id"],
                "status": res["status"],
                "peak_stress_mpa": spatial.get("peak_stress_mpa"),
                "p99_stress_mpa": spatial.get("p99_stress_mpa"),
                "safety_factor": spatial.get("safety_factor"),
                "safety_factor_p99": spatial.get("safety_factor_p99"),
                "required_safety_factor": req_sf,
                "passed_margin": spatial.get("passed_margin"),
                "strength_used_pct": spatial.get("strength_used_pct"),
                "max_displacement_mm": spatial.get("max_displacement_mm"),
                "peak_stress_location_mm": spatial.get("peak_stress_location_mm"),
                "first_buckling_factor": (
                    res.get("metrics", {}).get("first_buckling_factor", {}).get("value")
                    if isinstance(res.get("metrics", {}).get("first_buckling_factor"), dict)
                    else None
                ),
            }
        )

    return {
        "build_run_id": build_run_id,
        "mesh_run_id": mesh_run_id,
        "material": mat_cfg["material_name"],
        "case_count": len(results),
        "cases": results,
    }
