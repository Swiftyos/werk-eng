"""Gmsh tetrahedral/surface meshing adapter (Python API, CLI, or Docker)."""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..models import Quantity
from ..units import as_quantity, convertible
from .artifact_refs import (
    ResolvedArtifact,
    resolve_artifact_reference,
    resolve_run_artifact,
)
from .base import AdapterContext, AdapterError, AdapterResult
from .calculix_mesh import prepare_gmsh_occ_solids
from .runtime import (
    AdapterAvailability,
    ExecutionOutcome,
    ExecutionRuntime,
    ExecutionSpec,
    adapter_config,
    build_unavailable_result,
    evaluate_adapter_requirements,
    make_artifact,
    provenance_metadata,
    resolve_backend,
    safe_project_path,
)

GMSH_SPEC = ExecutionSpec(
    adapter="gmsh",
    domain="meshing",
    native_binaries=("gmsh",),
    python_packages=("gmsh",),
    docker_image=None,
    version_args=("-version",),
    install_hint="Install Gmsh via 'pip install eng-core[meshing]' or 'brew install gmsh'. No verified Docker image is configured.",
    timeout_seconds=180.0,
)


def parse_msh_stats(msh_text: str) -> dict[str, float]:
    """Parse Gmsh MSH v2 or v4 ASCII text for node/element counts and quality metrics."""
    lines = [line.strip() for line in msh_text.splitlines() if line.strip()]
    nodes: dict[int, tuple[float, float, float]] = {}
    elements: list[tuple[int, list[int]]] = []
    node_count = 0
    element_count = 0

    idx = 0
    while idx < len(lines):
        line = lines[idx]
        if line == "$Nodes":
            idx += 1
            if idx < len(lines):
                header = lines[idx].split()
                if len(header) == 1:
                    # MSH v2
                    node_count = int(header[0])
                    idx += 1
                    while idx < len(lines) and lines[idx] != "$EndNodes":
                        parts = lines[idx].split()
                        if len(parts) >= 4:
                            nodes[int(parts[0])] = (
                                float(parts[1]),
                                float(parts[2]),
                                float(parts[3]),
                            )
                        idx += 1
                elif len(header) >= 2:
                    # MSH v4: numEntityBlocks numNodes minNodeTag maxNodeTag
                    node_count = int(header[1])
                    idx += 1
                    while idx < len(lines) and lines[idx] != "$EndNodes":
                        block = lines[idx].split()
                        if len(block) == 4:
                            n_in_block = int(block[3])
                            idx += 1
                            tags = [
                                int(lines[idx + k])
                                for k in range(n_in_block)
                                if idx + k < len(lines)
                            ]
                            idx += n_in_block
                            for k, tag in enumerate(tags):
                                if idx + k < len(lines):
                                    coords = lines[idx + k].split()
                                    if len(coords) >= 3:
                                        nodes[tag] = (
                                            float(coords[0]),
                                            float(coords[1]),
                                            float(coords[2]),
                                        )
                            idx += n_in_block
                        else:
                            idx += 1
        elif line == "$Elements":
            idx += 1
            if idx < len(lines):
                header = lines[idx].split()
                if len(header) == 1:
                    # MSH v2
                    element_count = int(header[0])
                    idx += 1
                    while idx < len(lines) and lines[idx] != "$EndElements":
                        parts = lines[idx].split()
                        if len(parts) >= 4:
                            etype = int(parts[1])
                            ntags = int(parts[2])
                            conn = [int(v) for v in parts[3 + ntags :]]
                            elements.append((etype, conn))
                        idx += 1
                elif len(header) >= 2:
                    # MSH v4
                    element_count = int(header[1])
                    idx += 1
                    while idx < len(lines) and lines[idx] != "$EndElements":
                        block = lines[idx].split()
                        if len(block) == 4:
                            etype = int(block[2])
                            n_in_block = int(block[3])
                            idx += 1
                            for _ in range(n_in_block):
                                if idx < len(lines) and lines[idx] != "$EndElements":
                                    parts = lines[idx].split()
                                    if len(parts) >= 2:
                                        elements.append(
                                            (etype, [int(v) for v in parts[1:]])
                                        )
                                    idx += 1
                        else:
                            idx += 1
        idx += 1

    qualities: list[float] = []
    aspect_ratios: list[float] = []
    for etype, conn in elements:
        # Triangle (2) or Tetrahedron (4)
        if etype in (2, 4) and all(nid in nodes for nid in conn):
            pts = [nodes[nid] for nid in conn]
            edges: list[float] = []
            for a in range(len(pts)):
                for b in range(a + 1, len(pts)):
                    dx = pts[a][0] - pts[b][0]
                    dy = pts[a][1] - pts[b][1]
                    dz = pts[a][2] - pts[b][2]
                    edges.append(math.sqrt(dx * dx + dy * dy + dz * dz))
            if edges:
                e_min = min(edges)
                e_max = max(edges)
                if e_min > 0:
                    ar = e_max / e_min
                    aspect_ratios.append(ar)
                    qualities.append(max(0.0, min(1.0, 1.0 / ar)))

    return {
        "node_count": float(node_count or len(nodes)),
        "element_count": float(element_count or len(elements)),
        "min_quality": min(qualities) if qualities else 1.0,
        "mean_quality": (sum(qualities) / len(qualities)) if qualities else 1.0,
        "max_aspect_ratio": max(aspect_ratios) if aspect_ratios else 1.0,
    }


class MeshingAdapter:
    name = "meshing"
    implementation_name = "gmsh"
    version = "0.1.0"
    domain = "meshing"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(GMSH_SPEC, backend=backend)  # type: ignore[arg-type]
        return replace(availability, adapter=self.name)

    def _resolve_input(
        self, context: AdapterContext, config: dict[str, Any]
    ) -> tuple[Path, ResolvedArtifact | None]:
        raw_reference = config.get("input_artifact")
        if raw_reference is not None:
            resolved = resolve_artifact_reference(
                context.project_dir,
                raw_reference,
                role="step-ap242",
                adapter="cad_build",
            )
            return resolved.path, resolved

        build_run_id = context.parameters.get("build_run_id")
        if build_run_id is not None:
            if not isinstance(build_run_id, str):
                raise AdapterError("Gmsh build_run_id must be a string")
            resolved = resolve_run_artifact(
                context.project_dir,
                build_run_id,
                role="step-ap242",
                adapter="cad_build",
            )
            return resolved.path, resolved

        raw_input = config.get("input_file")
        if raw_input:
            try:
                path = safe_project_path(context.project_dir, str(raw_input))
            except ValueError as exc:
                raise AdapterError(f"Unsafe Gmsh input_file: {raw_input!r}") from exc
            if not path.is_file():
                raise AdapterError(f"Gmsh input geometry file not found: {raw_input}")
            return path, None
        raise AdapterError(
            "Gmsh requires input_artifact, same-run build_run_id, or explicit input_file; "
            "mutable artifacts/latest is never used"
        )

    def _physical_groups(
        self, config: dict[str, Any], dimension: int
    ) -> list[tuple[str, int, tuple[int, ...]]]:
        raw_groups = config.get("physical_groups", {})
        if not isinstance(raw_groups, Mapping):
            raise AdapterError("Gmsh physical_groups must be an object")
        groups: list[tuple[str, int, tuple[int, ...]]] = []
        for raw_name, raw_group in raw_groups.items():
            if not isinstance(raw_name, str) or not re.fullmatch(
                r"[A-Za-z_][A-Za-z0-9_.-]{0,79}", raw_name
            ):
                raise AdapterError(f"Invalid Gmsh physical-group name: {raw_name!r}")
            if not isinstance(raw_group, Mapping) or set(raw_group) != {
                "dimension",
                "entities",
            }:
                raise AdapterError(
                    f"Gmsh physical group {raw_name!r} requires dimension and entities"
                )
            raw_dimension = raw_group["dimension"]
            if isinstance(raw_dimension, bool) or not isinstance(raw_dimension, int):
                raise AdapterError(
                    f"Gmsh physical group {raw_name!r} dimension must be an integer"
                )
            group_dimension = raw_dimension
            if not 0 <= group_dimension <= min(3, dimension):
                raise AdapterError(
                    f"Gmsh physical group {raw_name!r} has invalid dimension {group_dimension}"
                )
            raw_entities = raw_group["entities"]
            if not isinstance(raw_entities, (list, tuple)) or not raw_entities:
                raise AdapterError(
                    f"Gmsh physical group {raw_name!r} entities must be a non-empty list"
                )
            if any(
                isinstance(entity, bool) or not isinstance(entity, int) or entity <= 0
                for entity in raw_entities
            ):
                raise AdapterError(
                    f"Gmsh physical group {raw_name!r} entities must be positive integers"
                )
            entities = tuple(raw_entities)
            if len(set(entities)) != len(entities):
                raise AdapterError(
                    f"Gmsh physical group {raw_name!r} contains duplicate entities"
                )
            groups.append((raw_name, group_dimension, entities))
        return groups

    @staticmethod
    def _physical_group_script(groups: list[tuple[str, int, tuple[int, ...]]]) -> str:
        keywords = {0: "Point", 1: "Line", 2: "Surface", 3: "Volume"}
        return "".join(
            f'Physical {keywords[dimension]}("{name}") = '
            + "{"
            + ", ".join(str(entity) for entity in entities)
            + "};\n"
            for name, dimension, entities in groups
        )

    @staticmethod
    def _apply_python_physical_groups(
        gmsh: Any, groups: list[tuple[str, int, tuple[int, ...]]]
    ) -> None:
        for name, dimension, entities in groups:
            available = {tag for _, tag in gmsh.model.getEntities(dimension)}
            missing = [entity for entity in entities if entity not in available]
            if missing:
                raise AdapterError(
                    f"Gmsh physical group {name!r} references missing entities: {missing}"
                )
            tag = gmsh.model.addPhysicalGroup(dimension, list(entities))
            gmsh.model.setPhysicalName(dimension, tag, name)

    def _convert_with_meshio(
        self, msh_path: Path, formats: list[str], out_dir: Path
    ) -> list[Path]:
        if not formats:
            return []
        try:
            import meshio
        except ImportError as exc:
            raise AdapterError(
                "Gmsh output conversions require optional meshio: " + ", ".join(formats)
            ) from exc
        try:
            mesh = meshio.read(msh_path)
        except Exception as exc:
            raise AdapterError(f"meshio could not read {msh_path.name}: {exc}") from exc

        exported: list[Path] = []
        for fmt in formats:
            ext = fmt.lower().lstrip(".")
            if not re.fullmatch(r"[a-z0-9]+", ext):
                raise AdapterError(f"Unsafe Gmsh output format: {fmt!r}")
            target = out_dir / f"mesh.{ext}"
            try:
                if ext == "inp":
                    # meshio's Abaqus writer raises KeyError('vertex') for Gmsh
                    # point cells.  They are not Abaqus elements; omit only those
                    # cells and never omit the requested output file itself.
                    cells = [cell for cell in mesh.cells if cell.type != "vertex"]
                    if not cells:
                        raise AdapterError(
                            "meshio Abaqus conversion has no element cells"
                        )
                    abaqus_mesh = meshio.Mesh(points=mesh.points, cells=cells)
                    meshio.write(target, abaqus_mesh, file_format="abaqus")
                else:
                    meshio.write(target, mesh)
            except AdapterError:
                raise
            except Exception as exc:
                raise AdapterError(f"meshio {ext} conversion failed: {exc}") from exc
            if not target.is_file():
                raise AdapterError(
                    f"meshio {ext} conversion did not create {target.name}"
                )
            exported.append(target)
        return exported

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        raw_length_unit = config.get("length_unit")
        if raw_length_unit is None:
            source = context.spine.root.source
            raw_length_unit = (
                source.length_unit
                if source is not None
                else context.spine.project.default_length_unit
            )
        if not isinstance(raw_length_unit, str) or not raw_length_unit.strip():
            raise AdapterError("Gmsh length_unit must be a non-empty string")
        length_unit = raw_length_unit.strip()
        if not convertible(
            {"value": 1, "unit": length_unit}, {"value": 1, "unit": "m"}
        ):
            raise AdapterError(
                f"Gmsh length_unit is not a length unit: {length_unit!r}"
            )

        mesh_size_mm = float(
            as_quantity(config.get("mesh_size", {"value": 5.0, "unit": "mm"}))
            .to("mm")
            .magnitude
        )
        min_size_mm = float(
            as_quantity(
                config.get(
                    "min_mesh_size",
                    {"value": max(0.1, mesh_size_mm * 0.5), "unit": "mm"},
                )
            )
            .to("mm")
            .magnitude
        )
        max_size_mm = float(
            as_quantity(
                config.get("max_mesh_size", {"value": mesh_size_mm * 2.0, "unit": "mm"})
            )
            .to("mm")
            .magnitude
        )
        dimension = int(config.get("dimension", 3))
        element_order = int(config.get("element_order", 1))
        raw_parts = config.get("parts")
        parts: list[str] | None = None
        if raw_parts is not None:
            if not isinstance(raw_parts, (list, tuple)) or not all(
                isinstance(item, str) for item in raw_parts
            ):
                raise AdapterError("Gmsh parts must be a list of part name strings")
            cleaned_parts = [item.strip() for item in raw_parts if item.strip()]
            parts = cleaned_parts or None
        union_solids = bool(config.get("union_solids", parts is not None))
        raw_formats = config.get("output_formats", ["msh"])
        if not isinstance(raw_formats, (list, tuple)) or not raw_formats:
            raise AdapterError("Gmsh output_formats must be a non-empty list")
        output_formats: list[str] = []
        for raw_format in raw_formats:
            if not isinstance(raw_format, str):
                raise AdapterError("Gmsh output formats must be strings")
            ext = raw_format.lower().lstrip(".")
            if not re.fullmatch(r"[a-z0-9]+", ext):
                raise AdapterError(f"Unsafe Gmsh output format: {raw_format!r}")
            if ext not in output_formats:
                output_formats.append(ext)
        timeout_seconds = float(
            config.get("timeout_seconds", GMSH_SPEC.timeout_seconds)
        )

        if dimension not in (2, 3):
            raise AdapterError(f"Gmsh dimension must be 2 or 3, got {dimension}")
        if element_order not in (1, 2):
            raise AdapterError(
                f"Gmsh element_order must be 1 or 2, got {element_order}"
            )
        if mesh_size_mm <= 0 or min_size_mm <= 0 or max_size_mm <= 0:
            raise AdapterError("Gmsh mesh sizes must be positive")
        physical_groups = self._physical_groups(config, dimension)
        input_path, resolved_input = self._resolve_input(context, config)
        suffix = input_path.suffix.lower()
        if not re.fullmatch(r"\.[a-z0-9]+", suffix):
            raise AdapterError(f"Unsupported Gmsh input filename: {input_path.name!r}")
        staged_input_name = f"input{suffix}"
        stage_dir = context.run_dir / "stage"
        union_geo = ""
        if union_solids and not parts:
            union_geo = (
                "v() = Volume{:};\n"
                "If (#v() > 1)\n"
                "  BooleanUnion{ Volume{v(0)}; Delete; }{ Volume{v(1:#v()-1)}; Delete; }\n"
                "EndIf\n"
            )
        geo_script = (
            f'SetFactory("OpenCASCADE");\n'
            f'Merge "{staged_input_name}";\n'
            + union_geo
            + f"Mesh.CharacteristicLengthMin = {min_size_mm:g};\n"
            f"Mesh.CharacteristicLengthMax = {max_size_mm:g};\n"
            f"Mesh.ElementOrder = {element_order};\n"
            f"Mesh.MshFileVersion = 2.2;\n"
            f"Mesh.SaveAll = 0;\n" + self._physical_group_script(physical_groups)
        )
        _, input_hash = self.runtime.stage_files(
            stage_dir,
            {
                staged_input_name: input_path.read_bytes(),
                "mesh.geo": geo_script,
            },
        )
        source_runs: list[dict[str, Any]] = []
        if resolved_input is not None:
            inputs = [resolved_input.artifact]
            source_runs.append(
                {
                    "run_id": resolved_input.run_id,
                    "adapter": resolved_input.run_adapter,
                    "artifact": resolved_input.descriptor(context.project_dir),
                }
            )
        else:
            inputs = [
                make_artifact(
                    input_path, context.project_dir, "meshing-input", "application/step"
                )
            ]
        inputs.append(
            make_artifact(
                stage_dir / "mesh.geo",
                context.project_dir,
                "meshing-script",
                "text/plain",
            )
        )

        msh_path = stage_dir / "mesh.msh"
        su2_path = stage_dir / "mesh.su2"
        # Try native Python API first when backend allows native and binary is not preferred.
        pkg, pkg_ver = self.runtime.find_python_package(GMSH_SPEC)
        native_bin = self.runtime.find_native_binary(GMSH_SPEC)
        use_python_api = backend in ("auto", "native") and pkg and (
            not native_bin or parts is not None or union_solids
        )
        if use_python_api:
            try:
                import gmsh

                gmsh.initialize()
                try:
                    gmsh.option.setNumber("General.Terminal", 0)
                    if parts is not None or union_solids:
                        prepare_gmsh_occ_solids(
                            gmsh,
                            stage_dir / staged_input_name,
                            parts=parts,
                            union_solids=union_solids,
                        )
                    else:
                        gmsh.open(str(stage_dir / staged_input_name))
                    gmsh.option.setNumber("Mesh.CharacteristicLengthMin", min_size_mm)
                    gmsh.option.setNumber("Mesh.CharacteristicLengthMax", max_size_mm)
                    gmsh.option.setNumber("Mesh.ElementOrder", element_order)
                    gmsh.option.setNumber("Mesh.MshFileVersion", 2.2)
                    gmsh.option.setNumber("Mesh.SaveAll", 0)
                    self._apply_python_physical_groups(gmsh, physical_groups)
                    gmsh.model.mesh.generate(dimension)
                    gmsh.write(str(msh_path))
                    if "su2" in output_formats:
                        gmsh.write(str(su2_path))
                finally:
                    gmsh.finalize()
            except AdapterError:
                raise
            except Exception as exc:
                raise AdapterError(
                    f"Gmsh Python execution/export failed: {exc}"
                ) from exc
            outcome = ExecutionOutcome(
                available=True,
                succeeded=msh_path.is_file()
                and ("su2" not in output_formats or su2_path.is_file()),
                backend="native",
                command=["python", "-m", "gmsh", str(stage_dir / "mesh.geo")],
                returncode=0 if msh_path.is_file() else 1,
                tool_version=pkg_ver,
                input_hash=input_hash,
            )
        else:
            cli_args = [
                "mesh.geo",
                f"-{dimension}",
                "-format",
                "msh2",
                "-o",
                "mesh.msh",
            ]
            outcome = self.runtime.execute(
                GMSH_SPEC,
                cli_args,
                run_dir=context.run_dir,
                work_dir=stage_dir,
                backend=backend,
                timeout_seconds=timeout_seconds,
                docker_command=["gmsh", *cli_args],
                input_hash=input_hash,
            )
            if not outcome.available:
                return build_unavailable_result(
                    self.implementation_name,
                    outcome,
                    context.run_dir,
                    context.project_dir,
                    inputs,
                )
            if not outcome.succeeded:
                raise AdapterError(
                    outcome.stderr.strip()
                    or outcome.stdout.strip()
                    or "Gmsh execution failed"
                )

        if not msh_path.is_file():
            raise AdapterError("Gmsh completed without writing mesh.msh")
        if "su2" in output_formats and not su2_path.is_file():
            if backend in ("auto", "native") and pkg and not native_bin:
                raise AdapterError("Gmsh completed without writing requested mesh.su2")
            su2_args = ["mesh.msh", "-0", "-format", "su2", "-o", "mesh.su2"]
            su2_outcome = self.runtime.execute(
                GMSH_SPEC,
                su2_args,
                run_dir=context.run_dir,
                work_dir=stage_dir,
                backend=backend,
                timeout_seconds=timeout_seconds,
                docker_command=["gmsh", *su2_args],
                input_hash=input_hash,
            )
            if not su2_outcome.available or not su2_outcome.succeeded:
                raise AdapterError(
                    "Gmsh native SU2 export failed: "
                    + (
                        su2_outcome.stderr.strip()
                        or su2_outcome.stdout.strip()
                        or su2_outcome.unavailable_reason
                        or "unknown execution error"
                    )
                )
            if not su2_path.is_file():
                raise AdapterError("Gmsh SU2 export did not create requested mesh.su2")
            outcome = replace(
                outcome,
                command=[*outcome.command, *su2_outcome.command],
                duration_seconds=outcome.duration_seconds
                + su2_outcome.duration_seconds,
            )

        stats = parse_msh_stats(msh_path.read_text(encoding="utf-8", errors="replace"))
        meshio_formats = [fmt for fmt in output_formats if fmt not in {"msh", "su2"}]
        extra_paths = self._convert_with_meshio(msh_path, meshio_formats, stage_dir)
        if "su2" in output_formats:
            extra_paths.insert(0, su2_path)

        metrics = {
            "node_count": Quantity(value=stats["node_count"], unit="count"),
            "element_count": Quantity(value=stats["element_count"], unit="count"),
            "min_quality": Quantity(
                value=round(stats["min_quality"], 6), unit="dimensionless"
            ),
            "mean_quality": Quantity(
                value=round(stats["mean_quality"], 6), unit="dimensionless"
            ),
            "max_aspect_ratio": Quantity(
                value=round(stats["max_aspect_ratio"], 6), unit="dimensionless"
            ),
            "target_mesh_size": Quantity(value=mesh_size_mm, unit="mm"),
        }

        details: dict[str, Any] = {
            "length_unit": length_unit,
            "dimension": dimension,
            "element_order": element_order,
            "mesh_size_mm": mesh_size_mm,
            "parts": parts,
            "union_solids": union_solids,
            "physical_groups": {
                name: {"dimension": group_dimension, "entities": list(entities)}
                for name, group_dimension, entities in physical_groups
            },
            "exported_formats": [
                "msh",
                *[path.suffix.lstrip(".") for path in extra_paths],
            ],
        }
        if source_runs:
            details["source_runs"] = source_runs
        report_path = context.run_dir / "gmsh-report.json"
        report_payload = {
            "adapter": self.name,
            **details,
            "metrics": {k: v.model_dump(mode="json") for k, v in metrics.items()},
            "inputs": [artifact.model_dump(mode="json") for artifact in inputs],
        }
        report_path.write_text(
            json.dumps(report_payload, indent=2) + "\n", encoding="utf-8"
        )

        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        artifacts = [
            report_artifact,
            make_artifact(msh_path, context.project_dir, "mesh-msh", "text/plain"),
            *[
                make_artifact(
                    path,
                    context.project_dir,
                    f"mesh-{path.suffix.lstrip('.')}",
                    "text/plain"
                    if path.suffix.lower() in {".inp", ".su2"}
                    else "application/octet-stream",
                )
                for path in extra_paths
            ],
        ]
        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_artifact.path]
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=artifacts,
            inputs=inputs,
            metadata=provenance_metadata(outcome, status, details),
            command=outcome.command,
        )
