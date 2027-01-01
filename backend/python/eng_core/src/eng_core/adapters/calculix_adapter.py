"""CalculiX (ccx) adapter for static structural, buckling, modal/vibration, and thermal FEA."""

from __future__ import annotations

import json
import math
import re
from dataclasses import replace
from typing import Any

from ..models import Quantity
from ..units import as_quantity
from .artifact_refs import resolve_artifact_reference
from .base import AdapterContext, AdapterError, AdapterResult
from .calculix_mesh import (
    GmshMesh,
    StaticCase,
    build_static_case,
    convert_c3d10_to_c3d4,
    extract_boundary_surface,
    parse_explicit_node_sets,
    parse_gmsh_msh2_ascii,
    preflight_static_case,
    render_calculix_include,
    sanitize_calculix_inp_mesh,
    should_fallback_to_c3d4,
    static_case_lines,
)
from .runtime import (
    AdapterAvailability,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    build_unavailable_result,
    evaluate_adapter_requirements,
    format_execution_error,
    make_artifact,
    provenance_metadata,
    resolve_backend,
    safe_project_path,
)

CALCULIX_SPEC = ExecutionSpec(
    adapter="calculix",
    domain="fea",
    native_binaries=("ccx", "ccx_2.21", "ccx_2.20"),
    docker_image=None,
    version_args=("-v",),
    install_hint="Install CalculiX 2.24 from conda-forge (osx-arm64/linux-aarch64) or build the official source. No verified Docker image is configured.",
    timeout_seconds=300.0,
)

_FLOAT_RE = re.compile(r"[-+]?\d*\.\d+(?:[eE][-+]?\d+)?|[-+]?\d+(?:[eE][-+]?\d+)?")


def generate_calculix_inp(
    *,
    analysis_type: str,
    youngs_modulus_mpa: float,
    poissons_ratio: float,
    density_tonne_mm3: float,
    thermal_conductivity_w_mm_k: float,
    load_force_n: float,
    ambient_temp_k: float,
    heat_flux_w_mm2: float,
    num_modes: int,
    length_mm: float = 100.0,
    width_mm: float = 20.0,
    height_mm: float = 10.0,
    mesh_include: str | None = None,
    static_case: StaticCase | None = None,
) -> str:
    """Generate a valid CalculiX .inp deck for static, buckling, modal, or thermal analysis."""
    if static_case is not None and (
        analysis_type not in ("static", "buckling") or not mesh_include
    ):
        raise AdapterError(
            "A resolved static_case requires static or buckling analysis and a mesh include"
        )
    lines = ["*HEADING", f"eng-core CalculiX {analysis_type} analysis"]
    if mesh_include:
        lines.append(f"*INCLUDE, INPUT={mesh_include}")
    else:
        L, W, H = length_mm, width_mm, height_mm
        lines.extend(
            [
                "*NODE, NSET=NALL",
                "1, 0.0, 0.0, 0.0",
                f"2, {L:g}, 0.0, 0.0",
                f"3, {L:g}, {W:g}, 0.0",
                f"4, 0.0, {W:g}, 0.0",
                f"5, 0.0, 0.0, {H:g}",
                f"6, {L:g}, 0.0, {H:g}",
                f"7, {L:g}, {W:g}, {H:g}",
                f"8, 0.0, {W:g}, {H:g}",
                "*ELEMENT, TYPE=C3D8, ELSET=EALL",
                "1, 1, 2, 3, 4, 5, 6, 7, 8",
                "*NSET, NSET=FIXED",
                "1, 4, 5, 8",
                "*NSET, NSET=LOADED",
                "2, 3, 6, 7",
            ]
        )

    lines.extend(
        [
            "*MATERIAL, NAME=MAT1",
            "*ELASTIC",
            f"{youngs_modulus_mpa:g}, {poissons_ratio:g}",
            "*DENSITY",
            f"{density_tonne_mm3:.6e}",
            "*CONDUCTIVITY",
            f"{thermal_conductivity_w_mm_k:.6e}",
            "*SOLID SECTION, ELSET=EALL, MATERIAL=MAT1",
        ]
    )

    if analysis_type == "static":
        lines.extend(["*STEP", "*STATIC"])
        if static_case is not None:
            lines.extend(static_case_lines(static_case))
            constrained_sets = sorted({c.node_set for c in static_case.constraints})
            for cset in constrained_sets:
                lines.extend([f"*NODE PRINT, NSET={cset}, TOTALS=ONLY", "RF"])
        else:
            nodal_force = load_force_n / 4.0
            lines.extend(
                [
                    "*BOUNDARY",
                    "FIXED, 1, 3, 0.0",
                    "*CLOAD",
                    f"LOADED, 3, {-nodal_force:g}",
                ]
            )
        lines.extend(
            [
                "*NODE PRINT, NSET=NALL",
                "U",
                "*EL PRINT, ELSET=EALL",
                "S",
                "*NODE FILE",
                "U, RF",
                "*EL FILE",
                "S",
                "*END STEP",
            ]
        )
    elif analysis_type == "buckling":
        lines.extend(["*STEP", "*BUCKLE", f"{max(1, num_modes)}"])
        if static_case is not None:
            lines.extend(static_case_lines(static_case))
        else:
            nodal_force = load_force_n / 4.0
            lines.extend(
                [
                    "*BOUNDARY",
                    "FIXED, 1, 3, 0.0",
                    "*CLOAD",
                    f"LOADED, 3, {-nodal_force:g}",
                ]
            )
        lines.extend(["*NODE FILE", "U", "*END STEP"])
    elif analysis_type == "modal":
        lines.extend(
            [
                "*STEP",
                "*FREQUENCY",
                f"{num_modes}",
                "*BOUNDARY",
                "FIXED, 1, 3, 0.0",
                "*NODE FILE",
                "U",
                "*END STEP",
            ]
        )
    elif analysis_type == "thermal":
        lines.extend(
            [
                "*INITIAL CONDITIONS, TYPE=TEMPERATURE",
                f"NALL, {ambient_temp_k:g}",
                "*STEP",
                "*HEAT TRANSFER, STEADY STATE",
                "*BOUNDARY",
                f"FIXED, 11, 11, {ambient_temp_k:g}",
                "*CFLUX",
                f"LOADED, 11, {heat_flux_w_mm2 * width_mm * height_mm / 4.0:g}",
                "*NODE PRINT, NSET=NALL",
                "NT",
                "*NODE FILE",
                "NT",
                "*END STEP",
            ]
        )
    return "\n".join(lines) + "\n"


def _von_mises(
    sxx: float, syy: float, szz: float, sxy: float, sxz: float, syz: float
) -> float:
    return math.sqrt(
        0.5 * ((sxx - syy) ** 2 + (syy - szz) ** 2 + (szz - sxx) ** 2)
        + 3.0 * (sxy**2 + sxz**2 + syz**2)
    )


def parse_calculix_dat(dat_text: str) -> dict[str, Any]:
    """Parse CalculiX .dat output for displacements, stresses, reactions, buckling, eigenfrequencies, and temperatures."""
    max_disp = 0.0
    has_disp = False
    max_vm = 0.0
    has_stress = False
    eigenfreqs: list[float] = []
    buckling_factors: list[float] = []
    temps: list[float] = []
    reaction_totals = [0.0, 0.0, 0.0]
    has_reactions = False
    nodal_disps: dict[int, tuple[float, float, float]] = {}

    section: str | None = None
    for raw_line in dat_text.splitlines():
        line = raw_line.strip()
        lower = line.lower()
        if not line:
            continue
        if "displacements" in lower and "for set" in lower:
            section = "disp"
            continue
        if "stresses" in lower and "for set" in lower:
            section = "stress"
            continue
        if "forces" in lower and "for set" in lower:
            section = "rf"
            continue
        if "total force" in lower and section == "rf":
            nums = _FLOAT_RE.findall(line)
            if len(nums) >= 3:
                try:
                    reaction_totals[0] += float(nums[0])
                    reaction_totals[1] += float(nums[1])
                    reaction_totals[2] += float(nums[2])
                    has_reactions = True
                except ValueError:
                    pass
            continue
        if "temperatures" in lower and "for set" in lower:
            section = "temp"
            continue
        compact = lower.replace(" ", "")
        if "buckling" in compact and "factor" in compact:
            section = "buckle"
            continue
        if "eigenvalue" in compact and "output" in compact:
            section = "eigen"
            continue

        nums = _FLOAT_RE.findall(line)
        if section == "disp" and len(nums) >= 4:
            try:
                nid = int(nums[0])
                ux, uy, uz = float(nums[1]), float(nums[2]), float(nums[3])
                nodal_disps[nid] = (ux, uy, uz)
                mag = math.sqrt(ux * ux + uy * uy + uz * uz)
                max_disp = max(max_disp, mag)
                has_disp = True
            except ValueError:
                pass
        elif section == "stress" and len(nums) >= 8:
            try:
                sxx, syy, szz, sxy, sxz, syz = (float(nums[k]) for k in range(2, 8))
                vm = _von_mises(sxx, syy, szz, sxy, sxz, syz)
                max_vm = max(max_vm, vm)
                has_stress = True
            except ValueError:
                pass
        elif section == "rf" and len(nums) >= 3 and "total" not in lower:
            # Handle TOTALS=ONLY summary lines where 3 floats appear directly
            if len(nums) == 3:
                try:
                    reaction_totals[0] += float(nums[0])
                    reaction_totals[1] += float(nums[1])
                    reaction_totals[2] += float(nums[2])
                    has_reactions = True
                except ValueError:
                    pass
        elif section == "temp" and len(nums) >= 2:
            try:
                temps.append(float(nums[1]))
            except ValueError:
                pass
        elif section == "buckle" and len(nums) >= 2:
            try:
                factor = float(nums[1])
                if math.isfinite(factor):
                    buckling_factors.append(factor)
            except ValueError:
                pass
        elif section == "eigen" and len(nums) >= 4:
            try:
                freq_hz = float(nums[3])
                if freq_hz >= 0:
                    eigenfreqs.append(freq_hz)
            except ValueError:
                pass

    out: dict[str, Any] = {}
    if has_disp:
        out["max_displacement_mm"] = max_disp
    if has_stress:
        out["max_von_mises_mpa"] = max_vm
    if has_reactions:
        out["reaction_force_n"] = [round(v, 4) for v in reaction_totals]
    if buckling_factors:
        out["buckling_factors"] = buckling_factors
    if eigenfreqs:
        out["eigenfrequencies_hz"] = eigenfreqs
    if temps:
        out["min_temperature_k"] = min(temps)
        out["max_temperature_k"] = max(temps)
    if nodal_disps:
        out["_nodal_displacements"] = nodal_disps
    return out


def parse_calculix_frd_fields(frd_text: str) -> dict[str, Any]:
    """Parse CalculiX .frd ASCII for both scalar summaries and per-node DISP/STRESS fields."""
    displacements: dict[int, tuple[float, float, float]] = {}
    von_mises: dict[int, float] = {}
    temps: list[float] = []

    block: str | None = None
    for raw_line in frd_text.splitlines():
        if raw_line.startswith(" -4"):
            header = raw_line.upper()
            if "DISP" in header:
                block = "disp"
            elif "STRESS" in header:
                block = "stress"
            elif "NDTEMP" in header:
                block = "temp"
            else:
                block = None
            continue
        if raw_line.startswith(" -3"):
            block = None
            continue
        if raw_line.startswith(" -1") and block:
            try:
                nid = int(raw_line[3:13].strip())
            except ValueError:
                nid = -1
            nums = re.findall(r"[-+]?\d*\.\d+(?:[eE][-+]?\d+)?", raw_line[13:])
            if block == "disp" and len(nums) >= 3:
                ux, uy, uz = float(nums[0]), float(nums[1]), float(nums[2])
                if nid > 0:
                    displacements[nid] = (ux, uy, uz)
            elif block == "stress" and len(nums) >= 6:
                sxx, syy, szz, sxy, syz, sxz = (float(nums[k]) for k in range(6))
                vm = _von_mises(sxx, syy, szz, sxy, sxz, syz)
                if nid > 0:
                    von_mises[nid] = vm
            elif block == "temp" and len(nums) >= 1:
                temps.append(float(nums[0]))

    out: dict[str, Any] = {}
    if displacements:
        out["max_displacement_mm"] = max(
            math.sqrt(u[0] * u[0] + u[1] * u[1] + u[2] * u[2])
            for u in displacements.values()
        )
        out["_nodal_displacements"] = displacements
    if von_mises:
        out["max_von_mises_mpa"] = max(von_mises.values())
        out["_nodal_von_mises"] = von_mises
    if temps:
        out["min_temperature_k"] = min(temps)
        out["max_temperature_k"] = max(temps)
    return out


def parse_calculix_frd(frd_text: str) -> dict[str, Any]:
    """Parse CalculiX .frd nodal results for DISP, STRESS, and NDTEMP scalar summaries."""
    fields = parse_calculix_frd_fields(frd_text)
    return {k: v for k, v in fields.items() if not k.startswith("_")}


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    idx = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(idx))
    hi = min(len(sorted_vals) - 1, lo + 1)
    frac = idx - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def slugify_case_key(label: str | None) -> str:
    """Convert a human-readable FEA case label into a stable URL/UI-safe slug."""
    raw = (label or "Static FEA").strip().lower()
    slug = re.sub(r"[^a-z0-9]+", "-", raw).strip("-")
    return slug or "static-fea"


def _build_spatial_analysis_and_field(
    mesh: GmshMesh,
    static_case: StaticCase | None,
    nodal_disps: dict[int, tuple[float, float, float]],
    nodal_vm: dict[int, float],
    *,
    yield_mpa: float,
    required_safety_factor: float,
    material_name: str,
    analysis_type: str,
    case_label: str | None,
    reaction_force_n: list[float] | None,
    featured: bool = True,
    case_key: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Build spatial hotspot diagnostics and viewer-ready fea-field.json payload."""
    bbox = mesh.bounding_box()
    diag = math.sqrt(
        (bbox["x"][1] - bbox["x"][0]) ** 2
        + (bbox["y"][1] - bbox["y"][0]) ** 2
        + (bbox["z"][1] - bbox["z"][0]) ** 2
    )
    min_hotspot_sep = max(15.0, diag * 0.08)

    peak_vm = 0.0
    p99_vm = 0.0
    peak_stress_node: int | None = None
    peak_stress_loc: list[float] | None = None
    top_hotspots: list[dict[str, Any]] = []

    if nodal_vm:
        valid_vm = [(nid, val) for nid, val in nodal_vm.items() if nid in mesh.nodes]
        valid_vm.sort(key=lambda item: item[1], reverse=True)
        if valid_vm:
            peak_stress_node, peak_vm = valid_vm[0]
            peak_stress_loc = [round(c, 3) for c in mesh.nodes[peak_stress_node]]
            sorted_asc = sorted(val for _, val in valid_vm)
            p99_vm = _percentile(sorted_asc, 99.0)

            for nid, val in valid_vm:
                if len(top_hotspots) >= 5:
                    break
                px, py, pz = mesh.nodes[nid]
                too_close = False
                for existing in top_hotspots:
                    ex, ey, ez = existing["location_mm"]
                    if math.sqrt((px - ex) ** 2 + (py - ey) ** 2 + (pz - ez) ** 2) < min_hotspot_sep:
                        too_close = True
                        break
                if not too_close:
                    top_hotspots.append(
                        {
                            "node_id": nid,
                            "location_mm": [round(px, 3), round(py, 3), round(pz, 3)],
                            "von_mises_mpa": round(val, 4),
                            "safety_factor": round(yield_mpa / val, 4) if val > 0 else None,
                        }
                    )

    max_disp = 0.0
    max_disp_node: int | None = None
    max_disp_loc: list[float] | None = None
    if nodal_disps:
        best_mag = -1.0
        for nid, (ux, uy, uz) in nodal_disps.items():
            if nid not in mesh.nodes:
                continue
            mag = math.sqrt(ux * ux + uy * uy + uz * uz)
            if mag > best_mag:
                best_mag = mag
                max_disp = mag
                max_disp_node = nid
                max_disp_loc = [round(c, 3) for c in mesh.nodes[nid]]

    sf = round(yield_mpa / peak_vm, 4) if peak_vm > 0 else None
    sf_p99 = round(yield_mpa / p99_vm, 4) if p99_vm > 0 else None
    singularity_ratio = round(peak_vm / p99_vm, 4) if p99_vm > 1e-9 else None
    passed_margin = bool(sf is not None and sf >= required_safety_factor)

    # Applied force sum & static equilibrium check
    applied_force = [0.0, 0.0, 0.0]
    load_annotations: list[dict[str, Any]] = []
    constraint_annotations: list[dict[str, Any]] = []
    if static_case is not None:
        grouped_loads: dict[tuple[str, str], list[float]] = {}
        for ld in static_case.loads:
            applied_force[ld.dof - 1] += ld.total_force_n
            key = (ld.node_set, ld.label or ld.node_set)
            vec = grouped_loads.setdefault(key, [0.0, 0.0, 0.0])
            vec[ld.dof - 1] += ld.total_force_n
        for (nset, label), vec in grouped_loads.items():
            mag = math.sqrt(vec[0] ** 2 + vec[1] ** 2 + vec[2] ** 2)
            nids = static_case.node_sets.get(nset, ())
            load_annotations.append(
                {
                    "node_set": nset,
                    "label": label,
                    "position_mm": mesh.centroid(nids),
                    "force_n": [round(v, 3) for v in vec],
                    "magnitude_n": round(mag, 3),
                    "mass_kg": round(mag / 9.80665, 2),
                    "direction": [round(v / mag, 4) for v in vec] if mag > 0 else [0.0, 0.0, -1.0],
                }
            )
        for c in static_case.constraints:
            nids = static_case.node_sets.get(c.node_set, ())
            constraint_annotations.append(
                {
                    "node_set": c.node_set,
                    "label": c.label or f"Fixed {c.node_set}",
                    "position_mm": mesh.centroid(nids),
                    "dofs": list(c.dofs),
                    "node_count": len(nids),
                }
            )

    equilibrium_error_pct: float | None = None
    if reaction_force_n is not None:
        app_mag = math.sqrt(sum(v * v for v in applied_force))
        if app_mag > 1e-6:
            residual = math.sqrt(
                sum((applied_force[i] + reaction_force_n[i]) ** 2 for i in range(3))
            )
            equilibrium_error_pct = round(100.0 * residual / app_mag, 4)

    resolved_case_key = (
        str(case_key).strip()
        if isinstance(case_key, str) and case_key.strip()
        else slugify_case_key(case_label)
    )
    summary = {
        "case_label": case_label or "Static FEA",
        "case_key": resolved_case_key,
        "featured": bool(featured),
        "analysis_type": analysis_type,
        "material_name": material_name,
        "yield_strength_mpa": round(yield_mpa, 4),
        "peak_stress_mpa": round(peak_vm, 4),
        "p99_stress_mpa": round(p99_vm, 4),
        "singularity_ratio": singularity_ratio,
        "safety_factor": sf,
        "safety_factor_p99": sf_p99,
        "required_safety_factor": round(required_safety_factor, 4),
        "passed_margin": passed_margin,
        "max_displacement_mm": round(max_disp, 6),
        "peak_stress_node_id": peak_stress_node,
        "peak_stress_location_mm": peak_stress_loc,
        "max_displacement_node_id": max_disp_node,
        "max_displacement_location_mm": max_disp_loc,
        "applied_force_n": [round(v, 3) for v in applied_force],
        "reaction_force_n": reaction_force_n,
        "equilibrium_error_pct": equilibrium_error_pct,
        "top_hotspots": top_hotspots,
        "node_count": len(mesh.nodes),
        "solid_element_count": len(mesh.solid_elements),
        "mesh_bbox_mm": bbox,
    }

    surface_node_ids, vertices_mm, triangles = extract_boundary_surface(mesh)
    surf_index_by_nid = {nid: idx for idx, nid in enumerate(surface_node_ids)}
    surf_disps: list[float] = []
    surf_vm: list[float] = []
    for nid in surface_node_ids:
        ux, uy, uz = nodal_disps.get(nid, (0.0, 0.0, 0.0))
        surf_disps.extend((round(ux, 6), round(uy, 6), round(uz, 6)))
        surf_vm.append(round(nodal_vm.get(nid, 0.0), 4))

    if static_case is not None:
        for ann in load_annotations:
            nids = static_case.node_sets.get(ann["node_set"], ())
            ann["surface_node_indices"] = [
                surf_index_by_nid[nid] for nid in nids if nid in surf_index_by_nid
            ]
        for ann in constraint_annotations:
            nids = static_case.node_sets.get(ann["node_set"], ())
            ann["surface_node_indices"] = [
                surf_index_by_nid[nid] for nid in nids if nid in surf_index_by_nid
            ]
    summary["strength_used_pct"] = (
        round(100.0 * peak_vm / yield_mpa, 2) if yield_mpa > 0 else None
    )

    field_payload = {
        "schema_version": 1,
        "case_label": case_label or "Static FEA",
        "case_key": resolved_case_key,
        "featured": bool(featured),
        "summary": summary,
        "mesh": {
            "vertices_mm": vertices_mm,
            "triangles": triangles,
            "surface_node_count": len(surface_node_ids),
            "surface_triangle_count": len(triangles) // 3,
            "total_node_count": len(mesh.nodes),
            "solid_element_count": len(mesh.solid_elements),
        },
        "fields": {
            "displacements_mm": surf_disps,
            "von_mises_mpa": surf_vm,
        },
        "annotations": {
            "loads": load_annotations,
            "constraints": constraint_annotations,
            "peak": (
                {
                    "label": f"Peak {peak_vm:.1f} MPa",
                    "position_mm": peak_stress_loc,
                    "von_mises_mpa": round(peak_vm, 4),
                    "safety_factor": sf,
                }
                if peak_stress_loc is not None
                else None
            ),
            "top_hotspots": top_hotspots,
        },
    }
    return summary, field_payload


class StructuralAnalysisAdapter:
    name = "structural_analysis"
    implementation_name = "calculix"
    version = "0.2.0"
    domain = "fea"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(CALCULIX_SPEC, backend=backend)  # type: ignore[arg-type]
        return replace(availability, adapter=self.name)

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        analysis_type = str(config.get("analysis_type", "static")).lower()
        if analysis_type not in ("static", "buckling", "modal", "thermal"):
            raise AdapterError(
                f"Unsupported CalculiX analysis_type {analysis_type!r}; expected static, buckling, modal, or thermal"
            )

        raw_mesh_artifact = config.get("mesh_artifact")
        raw_mesh = config.get("mesh_file")
        raw_static_case = config.get("static_case")
        raw_node_sets = config.get("node_sets")
        if raw_mesh_artifact is not None and raw_mesh is not None:
            raise AdapterError(
                "CalculiX accepts only one of mesh_artifact and mesh_file"
            )
        if raw_mesh_artifact is not None:
            if analysis_type not in ("static", "buckling"):
                raise AdapterError(
                    "CalculiX mesh_artifact currently supports static and buckling analysis only"
                )
            if raw_static_case is None:
                raise AdapterError(
                    "CalculiX mesh_artifact requires an explicit static_case"
                )
            missing_physics = [
                key for key in ("youngs_modulus", "poissons_ratio") if key not in config
            ]
            if missing_physics:
                raise AdapterError(
                    "CalculiX mesh_artifact requires explicit physics: "
                    + ", ".join(missing_physics)
                )
        elif raw_static_case is not None or raw_node_sets is not None:
            raise AdapterError(
                "CalculiX static_case and node_sets require mesh_artifact"
            )

        youngs_mpa = float(
            as_quantity(config.get("youngs_modulus", {"value": 210.0, "unit": "GPa"}))
            .to("MPa")
            .magnitude
        )
        poissons = float(config.get("poissons_ratio", 0.3))
        density_kg_m3 = float(
            as_quantity(config.get("density", {"value": 7850.0, "unit": "kg/m**3"}))
            .to("kg/m**3")
            .magnitude
        )
        density_tonne_mm3 = density_kg_m3 * 1e-12
        yield_mpa = float(
            as_quantity(config.get("yield_strength", {"value": 250.0, "unit": "MPa"}))
            .to("MPa")
            .magnitude
        )
        required_safety_factor = float(config.get("required_safety_factor", 1.5))
        material_name = str(config.get("material_name") or config.get("material") or "Structural Material")
        case_label = str(config["case_label"]) if config.get("case_label") else None
        featured = bool(config.get("featured", True))
        raw_case_key = config.get("case_key")
        case_key = (
            str(raw_case_key).strip()
            if isinstance(raw_case_key, str) and raw_case_key.strip()
            else slugify_case_key(case_label)
        )
        k_w_m_k = float(
            as_quantity(
                config.get("thermal_conductivity", {"value": 50.0, "unit": "W/(m*K)"})
            )
            .to("W/(m*K)")
            .magnitude
        )
        load_force_n = float(
            as_quantity(config.get("load_force", {"value": 1000.0, "unit": "N"}))
            .to("N")
            .magnitude
        )
        ambient_temp_k = float(
            as_quantity(config.get("ambient_temp", {"value": 293.15, "unit": "K"}))
            .to("K")
            .magnitude
        )
        heat_flux_w_m2 = float(
            as_quantity(config.get("heat_flux", {"value": 5000.0, "unit": "W/m**2"}))
            .to("W/m**2")
            .magnitude
        )
        num_modes = int(config.get("num_modes", 5))
        timeout_seconds = float(
            config.get("timeout_seconds", CALCULIX_SPEC.timeout_seconds)
        )
        if not math.isfinite(youngs_mpa) or youngs_mpa <= 0:
            raise AdapterError("CalculiX youngs_modulus must be finite and positive")
        if not math.isfinite(poissons) or not -1.0 < poissons < 0.5:
            raise AdapterError("CalculiX poissons_ratio must be between -1 and 0.5")

        sanitize_mesh = bool(config.get("sanitize_mesh", True))
        fallback_to_c3d4 = bool(config.get("fallback_to_c3d4", True))
        preflight_strict = bool(config.get("preflight_strict", False))
        staged: dict[str, str | bytes] = {}
        mesh_include: str | None = None
        extra_inputs: list[Any] = []
        source_runs: list[dict[str, Any]] = []
        static_case: StaticCase | None = None
        parsed_mesh: GmshMesh | None = None
        preflight_info: dict[str, Any] | None = None
        stripped_elements: dict[str, int] = {}
        if raw_mesh_artifact is not None:
            resolved = resolve_artifact_reference(
                context.project_dir,
                raw_mesh_artifact,
                role="mesh-msh",
                adapter="meshing",
            )
            try:
                msh_text = resolved.path.read_text(encoding="utf-8")
            except (OSError, UnicodeError) as exc:
                raise AdapterError(
                    "CalculiX mesh_artifact is not readable MSH ASCII"
                ) from exc
            parsed_mesh = parse_gmsh_msh2_ascii(msh_text)
            explicit_node_sets = parse_explicit_node_sets(parsed_mesh, raw_node_sets)
            static_case = build_static_case(
                parsed_mesh, raw_static_case, explicit_node_sets
            )
            preflight_info = preflight_static_case(parsed_mesh, static_case)
            if preflight_strict and not preflight_info["ok"]:
                raise AdapterError(
                    "FEA preflight failed: " + "; ".join(preflight_info["errors"])
                )
            staged["mesh.inc"] = render_calculix_include(
                parsed_mesh, static_case.node_sets
            )
            mesh_include = "mesh.inc"
            extra_inputs.append(resolved.artifact)
            source_runs.append(
                {
                    "run_id": resolved.run_id,
                    "adapter": resolved.run_adapter,
                    "artifact": resolved.descriptor(context.project_dir),
                }
            )
        elif raw_mesh:
            try:
                mesh_path = safe_project_path(context.project_dir, str(raw_mesh))
            except ValueError as exc:
                raise AdapterError(f"Unsafe CalculiX mesh_file: {raw_mesh!r}") from exc
            if not mesh_path.is_file():
                raise AdapterError(f"CalculiX mesh_file not found: {raw_mesh}")
            raw_bytes = mesh_path.read_bytes()
            if sanitize_mesh:
                try:
                    raw_text = raw_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    staged[mesh_path.name] = raw_bytes
                else:
                    sanitized_text, stripped_elements = sanitize_calculix_inp_mesh(
                        raw_text
                    )
                    staged[mesh_path.name] = sanitized_text
            else:
                staged[mesh_path.name] = raw_bytes
            mesh_include = mesh_path.name
            extra_inputs.append(
                make_artifact(mesh_path, context.project_dir, "fea-mesh", "text/plain")
            )

        inp_text = generate_calculix_inp(
            analysis_type=analysis_type,
            youngs_modulus_mpa=youngs_mpa,
            poissons_ratio=poissons,
            density_tonne_mm3=density_tonne_mm3,
            thermal_conductivity_w_mm_k=k_w_m_k * 1e-3,
            load_force_n=load_force_n,
            ambient_temp_k=ambient_temp_k,
            heat_flux_w_mm2=heat_flux_w_m2 * 1e-6,
            num_modes=num_modes,
            mesh_include=mesh_include,
            static_case=static_case,
        )
        staged["case.inp"] = inp_text
        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(stage_dir, staged)
        result_details: dict[str, Any] = {
            "analysis_type": analysis_type,
            "material_name": material_name,
            "required_safety_factor": required_safety_factor,
            "featured": featured,
            "case_key": case_key,
        }
        if case_label:
            result_details["case_label"] = case_label
        if source_runs:
            result_details["source_runs"] = source_runs
        if stripped_elements:
            result_details["sanitized_stripped_elements"] = stripped_elements
        if static_case is not None:
            result_details["static_case"] = static_case.metadata()
        if preflight_info is not None:
            result_details["preflight"] = preflight_info

        outcome = self.runtime.execute(
            CALCULIX_SPEC,
            ["-i", "case"],
            run_dir=context.run_dir,
            work_dir=stage_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            docker_command=["ccx", "-i", "case"],
            input_hash=input_hash,
        )
        active_mesh = parsed_mesh
        if (
            outcome.available
            and not outcome.succeeded
            and fallback_to_c3d4
            and parsed_mesh is not None
            and any(el.element_type == 11 for el in parsed_mesh.solid_elements)
            and should_fallback_to_c3d4(outcome.stdout, outcome.stderr)
        ):
            if isinstance(raw_node_sets, dict):
                c3d4_mesh, remapped_raw_sets = convert_c3d10_to_c3d4(
                    parsed_mesh, raw_node_sets
                )
                explicit_sets_c3d4 = parse_explicit_node_sets(
                    c3d4_mesh, remapped_raw_sets
                )
            else:
                c3d4_mesh = convert_c3d10_to_c3d4(parsed_mesh)
                explicit_sets_c3d4 = parse_explicit_node_sets(c3d4_mesh, None)
            static_case = build_static_case(
                c3d4_mesh, raw_static_case, explicit_sets_c3d4
            )
            active_mesh = c3d4_mesh
            staged["mesh.inc"] = render_calculix_include(
                c3d4_mesh, static_case.node_sets
            )
            staged["case.inp"] = generate_calculix_inp(
                analysis_type=analysis_type,
                youngs_modulus_mpa=youngs_mpa,
                poissons_ratio=poissons,
                density_tonne_mm3=density_tonne_mm3,
                thermal_conductivity_w_mm_k=k_w_m_k * 1e-3,
                load_force_n=load_force_n,
                ambient_temp_k=ambient_temp_k,
                heat_flux_w_mm2=heat_flux_w_m2 * 1e-6,
                num_modes=num_modes,
                mesh_include=mesh_include,
                static_case=static_case,
            )
            _, input_hash = self.runtime.stage_files(stage_dir, staged)
            result_details["element_order_fallback"] = "C3D10->C3D4"
            result_details["static_case"] = static_case.metadata()
            outcome = self.runtime.execute(
                CALCULIX_SPEC,
                ["-i", "case"],
                run_dir=context.run_dir,
                work_dir=stage_dir,
                backend=backend,
                timeout_seconds=timeout_seconds,
                docker_command=["ccx", "-i", "case"],
                input_hash=input_hash,
            )

        inputs = [*extra_inputs]
        if static_case is not None:
            inputs.append(
                make_artifact(
                    stage_dir / "mesh.inc",
                    context.project_dir,
                    "calculix-mesh-include",
                    "text/plain",
                )
            )
        inputs.append(
            make_artifact(
                stage_dir / "case.inp",
                context.project_dir,
                "calculix-inp",
                "text/plain",
            )
        )
        if not outcome.available:
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
                result_details,
            )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))

        parsed: dict[str, Any] = {}
        nodal_disps: dict[int, tuple[float, float, float]] = {}
        nodal_vm: dict[int, float] = {}
        dat_path = stage_dir / "case.dat"
        frd_path = stage_dir / "case.frd"
        if dat_path.is_file():
            dat_parsed = parse_calculix_dat(
                dat_path.read_text(encoding="utf-8", errors="replace")
            )
            if "_nodal_displacements" in dat_parsed:
                nodal_disps.update(dat_parsed.pop("_nodal_displacements"))
            parsed.update(dat_parsed)
        if frd_path.is_file():
            frd_parsed = parse_calculix_frd_fields(
                frd_path.read_text(encoding="utf-8", errors="replace")
            )
            if "_nodal_displacements" in frd_parsed:
                nodal_disps = frd_parsed.pop("_nodal_displacements")
            if "_nodal_von_mises" in frd_parsed:
                nodal_vm = frd_parsed.pop("_nodal_von_mises")
            for key, val in frd_parsed.items():
                parsed.setdefault(key, val)
        if static_case is not None and analysis_type == "static":
            displacement = parsed.get("max_displacement_mm")
            if not isinstance(displacement, (int, float)) or not math.isfinite(
                float(displacement)
            ):
                raise AdapterError(
                    "CalculiX static case produced no finite displacement output"
                )

        field_artifact = None
        spatial_summary: dict[str, Any] | None = None
        if active_mesh is not None and (nodal_disps or nodal_vm):
            spatial_summary, field_payload = _build_spatial_analysis_and_field(
                active_mesh,
                static_case,
                nodal_disps,
                nodal_vm,
                yield_mpa=yield_mpa,
                required_safety_factor=required_safety_factor,
                material_name=material_name,
                analysis_type=analysis_type,
                case_label=case_label,
                reaction_force_n=parsed.get("reaction_force_n"),
                featured=featured,
                case_key=case_key,
            )
            result_details["spatial_summary"] = spatial_summary
            field_path = context.run_dir / "fea-field.json"
            field_path.write_text(
                json.dumps(field_payload, separators=(",", ":")),
                encoding="utf-8",
            )
            field_artifact = make_artifact(
                field_path, context.project_dir, "fea-field", "application/json"
            )

        metrics: dict[str, Quantity] = {}
        if "max_von_mises_mpa" in parsed:
            vm = float(parsed["max_von_mises_mpa"])
            metrics["max_von_mises_stress"] = Quantity(value=round(vm, 6), unit="MPa")
            if vm > 0:
                metrics["safety_factor"] = Quantity(
                    value=round(yield_mpa / vm, 6), unit="dimensionless"
                )
        if spatial_summary and spatial_summary.get("p99_stress_mpa", 0.0) > 0.0:
            p99 = float(spatial_summary["p99_stress_mpa"])
            metrics["p99_von_mises_stress"] = Quantity(value=round(p99, 6), unit="MPa")
            metrics["safety_factor_p99"] = Quantity(
                value=round(yield_mpa / p99, 6), unit="dimensionless"
            )
        if "max_displacement_mm" in parsed:
            metrics["max_displacement"] = Quantity(
                value=round(float(parsed["max_displacement_mm"]), 6), unit="mm"
            )
        if "buckling_factors" in parsed and parsed["buckling_factors"]:
            factors = parsed["buckling_factors"]
            metrics["first_buckling_factor"] = Quantity(
                value=round(float(factors[0]), 6), unit="dimensionless"
            )
            for idx, bf in enumerate(factors[:10], start=1):
                metrics[f"buckling_factor_{idx}"] = Quantity(
                    value=round(float(bf), 6), unit="dimensionless"
                )
        if "eigenfrequencies_hz" in parsed:
            freqs = parsed["eigenfrequencies_hz"]
            metrics["first_eigenfrequency"] = Quantity(
                value=round(float(freqs[0]), 6), unit="Hz"
            )
            for idx, freq in enumerate(freqs[:10], start=1):
                metrics[f"eigenfrequency_{idx}"] = Quantity(
                    value=round(float(freq), 6), unit="Hz"
                )
        if "min_temperature_k" in parsed:
            metrics["min_temperature"] = Quantity(
                value=round(float(parsed["min_temperature_k"]), 6), unit="K"
            )
        if "max_temperature_k" in parsed:
            metrics["max_temperature"] = Quantity(
                value=round(float(parsed["max_temperature_k"]), 6), unit="K"
            )

        report_path = context.run_dir / "calculix-report.json"
        report_path.write_text(
            json.dumps(
                {
                    "adapter": self.name,
                    **result_details,
                    "parsed": parsed,
                    "inputs": [artifact.model_dump(mode="json") for artifact in inputs],
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        artifacts = [report_artifact]
        if field_artifact is not None:
            artifacts.append(field_artifact)
        if dat_path.is_file():
            artifacts.append(
                make_artifact(
                    dat_path, context.project_dir, "calculix-dat", "text/plain"
                )
            )
        if frd_path.is_file():
            artifacts.append(
                make_artifact(
                    frd_path, context.project_dir, "calculix-frd", "text/plain"
                )
            )

        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_artifact.path]
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=artifacts,
            inputs=inputs,
            metadata=provenance_metadata(outcome, status, result_details),
            command=outcome.command,
        )
