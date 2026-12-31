"""Headless Blender (Cycles) photoreal product rendering adapter."""

from __future__ import annotations

import json
from dataclasses import replace

from ..models import Quantity
from ..units import as_quantity
from .base import AdapterContext, AdapterError, AdapterResult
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
    read_json_report,
    resolve_backend,
    safe_project_path,
)

BLENDER_SPEC = ExecutionSpec(
    adapter="blender",
    domain="rendering",
    native_binaries=("blender",),
    docker_image="linuxserver/blender:latest",
    version_args=("--version",),
    install_hint="Install Blender ('brew install --cask blender' and add blender to PATH) or pull docker image linuxserver/blender:latest.",
    timeout_seconds=300.0,
)


def generate_blender_script(
    *,
    input_filename: str,
    output_filename: str,
    mode: str,
    engine: str,
    samples: int,
    resolution_x: int,
    resolution_y: int,
    camera_distance_m: float,
    camera_elevation_deg: float,
    explode_factor: float,
    cutaway_axis: str,
) -> str:
    """Generate a deterministic headless Cycles studio render script."""
    return f'''"""Auto-generated Blender studio render script ({mode})."""
import json
import math
import time
from pathlib import Path
import bpy

start = time.monotonic()
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = {engine!r}
if {engine!r} == "CYCLES":
    scene.cycles.device = "CPU"
    scene.cycles.samples = {samples}
scene.render.resolution_x = {resolution_x}
scene.render.resolution_y = {resolution_y}
scene.render.image_settings.file_format = "PNG"

src = str(Path({input_filename!r}).resolve())
ext = Path(src).suffix.lower()
if ext in (".gltf", ".glb"):
    bpy.ops.import_scene.gltf(filepath=src)
elif ext == ".stl":
    bpy.ops.wm.stl_import(filepath=src)
elif ext == ".obj":
    bpy.ops.wm.obj_import(filepath=src)

meshes = [obj for obj in scene.objects if obj.type == "MESH"]
if {mode!r} == "exploded" and len(meshes) > 1:
    for idx, obj in enumerate(meshes):
        obj.location.z += idx * {explode_factor:g} * 0.05
elif {mode!r} == "cutaway" and meshes:
    bpy.ops.mesh.primitive_cube_add(size=10.0)
    cutter = bpy.context.active_object
    axis = {cutaway_axis!r}
    setattr(cutter.location, axis, 5.0)
    for obj in meshes:
        mod = obj.modifiers.new(name="Cutaway", type="BOOLEAN")
        mod.operation = "DIFFERENCE"
        mod.object = cutter
    cutter.hide_render = True

# Studio 3-point softbox lighting
for name, loc, energy in [
    ("KeySoftbox", (2.0, -2.0, 2.5), 250.0),
    ("FillSoftbox", (-2.2, -1.5, 1.5), 110.0),
    ("RimSoftbox", (0.0, 2.5, 2.0), 160.0),
]:
    light_data = bpy.data.lights.new(name=name, type="AREA")
    light_data.energy = energy
    light_data.size = 1.2
    light_obj = bpy.data.objects.new(name=name, object_data=light_data)
    light_obj.location = loc
    scene.collection.objects.link(light_obj)

cam_data = bpy.data.cameras.new("StudioCamera")
cam_obj = bpy.data.objects.new("StudioCamera", cam_data)
elev = math.radians({camera_elevation_deg:g})
dist = {camera_distance_m:g}
cam_obj.location = (dist * math.cos(elev), -dist * math.cos(elev), dist * math.sin(elev))
scene.collection.objects.link(cam_obj)
scene.camera = cam_obj

rendered_files = []
if {mode!r} == "milestone":
    milestone_views = [
        ("render-milestone-front-iso.png", (dist * math.cos(elev), -dist * math.cos(elev), dist * math.sin(elev)), False),
        ("render-milestone-rear-iso.png", (-dist * math.cos(elev), dist * math.cos(elev), dist * math.sin(elev)), False),
        ("render-milestone-top.png", (0.0, -0.01 * dist, dist * 1.35), False),
        ("render-milestone-cutaway.png", (dist * math.cos(elev), -dist * math.cos(elev), dist * math.sin(elev)), True),
    ]
    for view_name, loc, apply_cutaway in milestone_views:
        cam_obj.location = loc
        cutter = None
        if apply_cutaway and meshes:
            bpy.ops.mesh.primitive_cube_add(size=10.0)
            cutter = bpy.context.active_object
            setattr(cutter.location, {cutaway_axis!r}, 5.0)
            for obj in meshes:
                mod = obj.modifiers.new(name="MilestoneCutaway", type="BOOLEAN")
                mod.operation = "DIFFERENCE"
                mod.object = cutter
            cutter.hide_render = True
        view_path = Path(view_name).resolve()
        scene.render.filepath = str(view_path)
        bpy.ops.render.render(write_still=True)
        rendered_files.append(view_name)
        if cutter is not None:
            for obj in meshes:
                mod = obj.modifiers.get("MilestoneCutaway")
                if mod is not None:
                    obj.modifiers.remove(mod)
            bpy.data.objects.remove(cutter, do_unlink=True)
    out_path = Path(rendered_files[0]).resolve()
else:
    out_path = Path({output_filename!r}).resolve()
    scene.render.filepath = str(out_path)
    bpy.ops.render.render(write_still=True)
    rendered_files.append({output_filename!r})

elapsed = time.monotonic() - start
total_bytes = sum(
    Path(name).stat().st_size for name in rendered_files if Path(name).is_file()
)
meta = {{
    "mode": {mode!r},
    "engine": {engine!r},
    "samples": {samples},
    "resolution_x": {resolution_x},
    "resolution_y": {resolution_y},
    "render_time_s": round(elapsed, 4),
    "mesh_count": len(meshes),
    "rendered_files": rendered_files,
    "rendered_view_count": len(rendered_files),
    "output_bytes": total_bytes,
}}
Path("blender-summary.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
'''


class ModelingAdapter:
    name = "modeling"
    implementation_name = "blender"
    version = "0.1.0"
    domain = "rendering"
    requires_build = False

    def __init__(self, runtime: ExecutionRuntime | None = None) -> None:
        self.runtime = runtime or ExecutionRuntime()

    def probe_availability(self, backend: str = "auto") -> AdapterAvailability:
        availability = self.runtime.probe(BLENDER_SPEC, backend=backend)  # type: ignore[arg-type]
        return replace(availability, adapter=self.name)

    def run(self, context: AdapterContext) -> AdapterResult:
        config = adapter_config(context.spine, self.name, context.parameters)
        backend = resolve_backend(context.parameters, config)
        mode = str(config.get("mode", "studio")).lower()
        if mode not in ("studio", "cutaway", "exploded", "milestone"):
            raise AdapterError(
                f"Unsupported Blender mode {mode!r}; expected studio, cutaway, exploded, or milestone"
            )

        raw_input = config.get("input_file")
        if raw_input:
            input_path = safe_project_path(context.project_dir, str(raw_input))
        else:
            input_path = context.project_dir / "artifacts" / "latest" / "assembly.gltf"
        if not input_path.is_file():
            raise AdapterError(
                f"Blender input mesh/glTF not found: {raw_input or input_path.name}"
            )

        engine = str(config.get("engine", "CYCLES"))
        samples = int(config.get("samples", 64))
        resolution_x = int(config.get("resolution_x", 1280))
        resolution_y = int(config.get("resolution_y", 720))
        camera_distance_m = float(
            as_quantity(config.get("camera_distance", {"value": 0.5, "unit": "m"}))
            .to("m")
            .magnitude
        )
        camera_elevation_deg = float(
            as_quantity(config.get("camera_elevation", {"value": 25.0, "unit": "deg"}))
            .to("deg")
            .magnitude
        )
        explode_factor = float(config.get("explode_factor", 1.0))
        cutaway_axis = str(config.get("cutaway_axis", "x")).lower()
        timeout_seconds = float(
            config.get("timeout_seconds", BLENDER_SPEC.timeout_seconds)
        )

        if samples < 1 or resolution_x < 16 or resolution_y < 16:
            raise AdapterError("Blender samples and resolution must be positive")
        if cutaway_axis not in ("x", "y", "z"):
            raise AdapterError("Blender cutaway_axis must be 'x', 'y', or 'z'")

        output_filename = f"render-{mode}.png"
        script_text = generate_blender_script(
            input_filename=input_path.name,
            output_filename=output_filename,
            mode=mode,
            engine=engine,
            samples=samples,
            resolution_x=resolution_x,
            resolution_y=resolution_y,
            camera_distance_m=camera_distance_m,
            camera_elevation_deg=camera_elevation_deg,
            explode_factor=explode_factor,
            cutaway_axis=cutaway_axis,
        )
        stage_dir = context.run_dir / "stage"
        _, input_hash = self.runtime.stage_files(
            stage_dir,
            {
                input_path.name: input_path.read_bytes(),
                "render.py": script_text,
            },
        )
        inputs = [
            make_artifact(
                input_path, context.project_dir, "render-input", "model/gltf+json"
            ),
            make_artifact(
                stage_dir / "render.py",
                context.project_dir,
                "render-script",
                "text/x-python",
            ),
        ]

        cli_args = ["--background", "--python-exit-code", "1", "--python", "render.py"]
        outcome = self.runtime.execute(
            BLENDER_SPEC,
            cli_args,
            run_dir=context.run_dir,
            work_dir=stage_dir,
            backend=backend,
            timeout_seconds=timeout_seconds,
            docker_command=["blender", *cli_args],
            input_hash=input_hash,
        )
        if not outcome.available:
            return build_unavailable_result(
                self.name,
                outcome,
                context.run_dir,
                context.project_dir,
                inputs,
                {"mode": mode},
            )
        if not outcome.succeeded:
            raise AdapterError(format_execution_error(self.name, outcome))

        summary_path = stage_dir / "blender-summary.json"
        summary = read_json_report(summary_path, self.name, outcome)
        render_path = stage_dir / output_filename

        metrics = {
            "render_width": Quantity(
                value=float(summary.get("resolution_x", resolution_x)), unit="count"
            ),
            "render_height": Quantity(
                value=float(summary.get("resolution_y", resolution_y)), unit="count"
            ),
            "samples": Quantity(
                value=float(summary.get("samples", samples)), unit="count"
            ),
            "render_time": Quantity(
                value=float(summary.get("render_time_s", outcome.duration_seconds)),
                unit="s",
            ),
            "output_image_bytes": Quantity(
                value=float(
                    summary.get(
                        "output_bytes",
                        render_path.stat().st_size if render_path.is_file() else 0,
                    )
                ),
                unit="count",
            ),
            "rendered_view_count": Quantity(
                value=float(summary.get("rendered_view_count", 1)),
                unit="count",
            ),
        }

        report_path = context.run_dir / "blender-report.json"
        report_path.write_text(
            json.dumps({"adapter": self.name, "summary": summary}, indent=2) + "\n",
            encoding="utf-8",
        )
        report_artifact = make_artifact(
            report_path, context.project_dir, "solver-report", "application/json"
        )
        artifacts = [report_artifact]
        raw_rendered = summary.get("rendered_files")
        rendered_names = (
            [str(item) for item in raw_rendered]
            if isinstance(raw_rendered, list) and raw_rendered
            else [output_filename]
        )
        rendered_pngs = 0
        for name in rendered_names:
            candidate = stage_dir / name
            if candidate.is_file() and candidate.stat().st_size > 0:
                rendered_pngs += 1
                artifacts.append(
                    make_artifact(
                        candidate, context.project_dir, "product-render", "image/png"
                    )
                )
        if rendered_pngs == 0:
            raise AdapterError(
                f"{self.name} did not produce a non-empty rendered PNG "
                f"(expected one of {rendered_names}; "
                f"{format_execution_error(self.name, outcome)})."
            )

        results, status = evaluate_adapter_requirements(
            context.spine, self.name, metrics, [report_artifact.path]
        )
        return AdapterResult(
            metrics=metrics,
            requirement_results=results,
            artifacts=artifacts,
            inputs=inputs,
            metadata=provenance_metadata(
                outcome, status, {"mode": mode, "engine": engine}
            ),
            command=outcome.command,
        )
