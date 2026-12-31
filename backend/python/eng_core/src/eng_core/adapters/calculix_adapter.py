"""CalculiX (ccx) adapter for static structural, modal/vibration, and thermal FEA."""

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
    parse_explicit_node_sets,
    parse_gmsh_msh2_ascii,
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
    """Generate a valid CalculiX .inp deck for static, modal, or thermal analysis."""
    if static_case is not None and (analysis_type != "static" or not mesh_include):
        raise AdapterError(
            "A resolved static_case requires static analysis and a mesh include"
        )
    lines = ["*HEADING", f"eng-core CalculiX {analysis_type} analysis"]
    if mesh_include:
        lines.append(f"*INCLUDE, INPUT={mesh_include}")
    else:
        # Minimal valid 8-node brick (C3D8) block mesh in mm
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
        else:
            # Legacy built-in brick and explicit include behavior: four loaded nodes.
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
                "U",
                "*EL FILE",
                "S",
                "*END STEP",
            ]
        )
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
    """Parse CalculiX .dat output for displacements, stresses, eigenfrequencies, and temperatures."""
    max_disp = 0.0
    has_disp = False
    max_vm = 0.0
    has_stress = False
    eigenfreqs: list[float] = []
    temps: list[float] = []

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
        if "temperatures" in lower and "for set" in lower:
            section = "temp"
            continue
        compact = lower.replace(" ", "")
        if "eigenvalue" in compact and "output" in compact:
            section = "eigen"
            continue

        nums = re.findall(
            r"[-+]?\d*\.\d+(?:[eE][-+]?\d+)?|[-+]?\d+(?:[eE][-+]?\d+)?", line
        )
        if section == "disp" and len(nums) >= 4:
            try:
                ux, uy, uz = float(nums[1]), float(nums[2]), float(nums[3])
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
        elif section == "temp" and len(nums) >= 2:
            try:
                temps.append(float(nums[1]))
            except ValueError:
                pass
        elif section == "eigen" and len(nums) >= 4:
            # CalculiX table: MODE NO, EIGENVALUE, REAL PART (RAD/TIME), REAL PART (CYCLES/TIME = Hz)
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
    if eigenfreqs:
        out["eigenfrequencies_hz"] = eigenfreqs
    if temps:
        out["min_temperature_k"] = min(temps)
        out["max_temperature_k"] = max(temps)
    return out


def parse_calculix_frd(frd_text: str) -> dict[str, Any]:
    """Parse CalculiX .frd nodal results for DISP, STRESS, and NDTEMP blocks."""
    max_disp = 0.0
    has_disp = False
    max_vm = 0.0
    has_stress = False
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
            nums = re.findall(r"[-+]?\d*\.\d+(?:[eE][-+]?\d+)?", raw_line[13:])
            if block == "disp" and len(nums) >= 3:
                ux, uy, uz = float(nums[0]), float(nums[1]), float(nums[2])
                max_disp = max(max_disp, math.sqrt(ux * ux + uy * uy + uz * uz))
                has_disp = True
            elif block == "stress" and len(nums) >= 6:
                sxx, syy, szz, sxy, syz, sxz = (float(nums[k]) for k in range(6))
                max_vm = max(max_vm, _von_mises(sxx, syy, szz, sxy, sxz, syz))
                has_stress = True
            elif block == "temp" and len(nums) >= 1:
                temps.append(float(nums[0]))

    out: dict[str, Any] = {}
    if has_disp:
        out["max_displacement_mm"] = max_disp
    if has_stress:
        out["max_von_mises_mpa"] = max_vm
    if temps:
        out["min_temperature_k"] = min(temps)
        out["max_temperature_k"] = max(temps)
    return out


class StructuralAnalysisAdapter:
    name = "structural_analysis"
    implementation_name = "calculix"
    version = "0.1.0"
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
        if analysis_type not in ("static", "modal", "thermal"):
            raise AdapterError(
                f"Unsupported CalculiX analysis_type {analysis_type!r}; expected static, modal, or thermal"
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
            if analysis_type != "static":
                raise AdapterError(
                    "CalculiX mesh_artifact currently supports static analysis only"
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
        staged: dict[str, str | bytes] = {}
        mesh_include: str | None = None
        extra_inputs: list[Any] = []
        source_runs: list[dict[str, Any]] = []
        static_case: StaticCase | None = None
        parsed_mesh: GmshMesh | None = None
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
        result_details: dict[str, Any] = {"analysis_type": analysis_type}
        if source_runs:
            result_details["source_runs"] = source_runs
        if stripped_elements:
            result_details["sanitized_stripped_elements"] = stripped_elements
        if static_case is not None:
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
        if (
            outcome.available
            and not outcome.succeeded
            and fallback_to_c3d4
            and parsed_mesh is not None
            and any(el.element_type == 11 for el in parsed_mesh.solid_elements)
            and should_fallback_to_c3d4(outcome.stdout, outcome.stderr)
        ):
            c3d4_mesh = convert_c3d10_to_c3d4(parsed_mesh)
            explicit_sets_c3d4 = parse_explicit_node_sets(
                c3d4_mesh,
                {
                    name: [nid for nid in ids if nid in c3d4_mesh.nodes]
                    for name, ids in raw_node_sets.items()
                }
                if isinstance(raw_node_sets, dict)
                else None,
            )
            static_case = build_static_case(
                c3d4_mesh, raw_static_case, explicit_sets_c3d4
            )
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
        dat_path = stage_dir / "case.dat"
        frd_path = stage_dir / "case.frd"
        if dat_path.is_file():
            parsed.update(
                parse_calculix_dat(
                    dat_path.read_text(encoding="utf-8", errors="replace")
                )
            )
        if frd_path.is_file():
            frd_parsed = parse_calculix_frd(
                frd_path.read_text(encoding="utf-8", errors="replace")
            )
            for key, val in frd_parsed.items():
                parsed.setdefault(key, val)
        if static_case is not None:
            displacement = parsed.get("max_displacement_mm")
            if not isinstance(displacement, (int, float)) or not math.isfinite(
                float(displacement)
            ):
                raise AdapterError(
                    "CalculiX static case produced no finite displacement output"
                )

        metrics: dict[str, Quantity] = {}
        if "max_von_mises_mpa" in parsed:
            vm = float(parsed["max_von_mises_mpa"])
            metrics["max_von_mises_stress"] = Quantity(value=round(vm, 6), unit="MPa")
            if vm > 0:
                metrics["safety_factor"] = Quantity(
                    value=round(yield_mpa / vm, 6), unit="dimensionless"
                )
        if "max_displacement_mm" in parsed:
            metrics["max_displacement"] = Quantity(
                value=round(float(parsed["max_displacement_mm"]), 6), unit="mm"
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
