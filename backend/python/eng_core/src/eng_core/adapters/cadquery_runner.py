"""Subprocess entry point for project-owned CadQuery generative scripts.

Contract: build(parameters, **args) returns cq.Workplane, cq.Shape, or cq.Assembly.
Quantities are passed as pint.Quantity objects. CadQuery coordinates are interpreted
in the source node's declared length_unit (mm for the example project).
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import json
import math
import sys
import traceback
from collections.abc import Callable
from pathlib import Path
from typing import Any

import cadquery as cq
import pint
from OCP.Interface import Interface_Static
from OCP.STEPControl import STEPControl_Writer

ureg = pint.UnitRegistry()


def decode(value: Any) -> Any:
    if isinstance(value, dict):
        if "value" in value and "unit" in value and len(value) == 2:
            raw_mag = value["value"]
            if isinstance(raw_mag, bool) or not isinstance(raw_mag, (int, float)):
                raise ValueError(
                    f"Quantity value must be a finite number, got {raw_mag!r}"
                )
            return ureg.Quantity(float(raw_mag), str(value["unit"]).replace("^", "**"))
        return {key: decode(item) for key, item in value.items()}
    if isinstance(value, list):
        return [decode(item) for item in value]
    return value


def load_entrypoint(script: Path, entrypoint: str) -> Callable[..., object]:
    spec = importlib.util.spec_from_file_location(
        "eng_project_generative_source", script
    )
    if spec is None or spec.loader is None:
        raise ValueError(f"Cannot load Python source {script}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    with contextlib.redirect_stdout(sys.stderr):
        spec.loader.exec_module(module)
    function: object = getattr(module, entrypoint, None)
    if not callable(function):
        raise ValueError(f"{script} has no callable {entrypoint!r}")
    return function


def as_shape(result: Any) -> tuple[Any, Any]:
    if isinstance(result, cq.Assembly):
        return result, result.toCompound()
    if isinstance(result, cq.Workplane):
        vals = result.vals()
        if not vals:
            raise ValueError("CadQuery Workplane contains no geometry (empty vals())")
        shapes = [val for val in vals if isinstance(val, cq.Shape)]
        if not shapes:
            raise ValueError("CadQuery Workplane contains no Shape geometry in vals()")
        if len(shapes) == 1:
            return result, shapes[0]
        return result, cq.Compound.makeCompound(shapes)
    if isinstance(result, cq.Shape):
        return cq.Workplane(obj=result), result
    raise ValueError(
        f"Expected CadQuery Workplane, Shape, or Assembly, got {type(result).__name__}"
    )


def export_step(result: Any, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # Register the schema parameter before setting it; otherwise OCP silently ignores it.
    STEPControl_Writer()
    # AP242DIS is the AP242 DIS schema selector understood by OCP's STEP writer.
    try:
        if not Interface_Static.SetCVal_s("write.step.schema", "AP242DIS"):
            raise ValueError("OCP did not accept the AP242DIS STEP schema")
    except AttributeError as exc:
        if not Interface_Static.SetCVal("write.step.schema", "AP242DIS"):
            raise ValueError("OCP did not accept the AP242DIS STEP schema") from exc
    if isinstance(result, cq.Assembly):
        result.save(str(path), exportType="STEP")
    else:
        cq.exporters.export(result, str(path), exportType="STEP")


def mesh_result(
    result: Any,
    length_unit: str,
    *,
    relative_tolerance: float = 0.0001,
    angular_tolerance: float = 0.05,
) -> dict[str, Any]:
    _, shape = as_shape(result)
    if (
        not math.isfinite(relative_tolerance)
        or relative_tolerance <= 0
        or not math.isfinite(angular_tolerance)
        or angular_tolerance <= 0
    ):
        raise ValueError(
            "CadQuery viewport mesh tolerances must be positive and finite"
        )
    # CadQuery passes relative=True to OCCT; 0.15 allowed 15% edge deviation.
    vertices, triangles = shape.tessellate(
        relative_tolerance, angularTolerance=angular_tolerance
    )
    box = shape.BoundingBox()
    return {
        "vertices": [[vertex.x, vertex.y, vertex.z] for vertex in vertices],
        "triangles": [list(triangle) for triangle in triangles],
        "length_unit": length_unit,
        "volume": float(shape.Volume()),
        "volume_unit": f"{length_unit}**3",
        "bounds": {
            "x": [float(box.xmin), float(box.xmax)],
            "y": [float(box.ymin), float(box.ymax)],
            "z": [float(box.zmin), float(box.zmax)],
        },
    }


def location(transform: dict[str, Any], length_unit: str) -> cq.Location:
    translation = transform.get("translation")
    vector = cq.Vector(0, 0, 0)
    if translation:
        coordinates = []
        for axis in ("x", "y", "z"):
            quantity = decode(translation[axis])
            coordinates.append(float(quantity.to(length_unit).magnitude))
        vector = cq.Vector(*coordinates)
    rotation = transform.get("rotation")
    if rotation:
        angle = float(decode(rotation["angle"]).to("deg").magnitude)
        raw_axis = rotation.get("axis", {"x": 0, "y": 0, "z": 1})
        axis_values = [float(raw_axis.get(axis, 0)) for axis in ("x", "y", "z")]
        length = math.sqrt(sum(value * value for value in axis_values))
        if length == 0 and abs(angle) > 1e-12:
            raise ValueError("A nonzero rotation needs a nonzero axis")
        if length:
            axis_values = [value / length for value in axis_values]
        if abs(angle) > 1e-12:
            return cq.Location(vector, cq.Vector(*axis_values), angle)
    return cq.Location(vector)


def build(request: dict[str, Any]) -> dict[str, Any]:
    function = load_entrypoint(Path(request["script"]), request["entrypoint"])
    parameters = {
        key: decode(value) for key, value in request.get("parameters", {}).items()
    }
    with contextlib.redirect_stdout(sys.stderr):
        result = function(parameters, **request.get("args", {}))
    exportable, _ = as_shape(result)
    step_path = Path(request["step_path"])
    export_step(exportable, step_path)
    mesh = mesh_result(
        result,
        request.get("length_unit", "mm"),
        relative_tolerance=float(request.get("mesh_relative_tolerance", 0.0001)),
        angular_tolerance=float(request.get("mesh_angular_tolerance", 0.05)),
    )
    mesh_path = Path(request["mesh_path"])
    mesh_path.parent.mkdir(parents=True, exist_ok=True)
    mesh_path.write_text(json.dumps(mesh, indent=2) + "\n", encoding="utf-8")
    return {
        "step_path": str(step_path),
        "mesh_path": str(mesh_path),
        "node_id": request["node_id"],
    }


def assemble(request: dict[str, Any]) -> dict[str, Any]:
    assembly = cq.Assembly(name=request["node_id"])
    for child in request.get("children", []):
        child_id = child["node_id"]
        transform = child.get("transform", {})
        if float(transform.get("scale", 1)) != 1:
            raise ValueError(
                f"Child {child_id!r}: the CadQuery assembly adapter requires scale=1; "
                "apply scale in the generative script"
            )
        try:
            child_loc = location(transform, child.get("length_unit", "mm"))
        except Exception as exc:
            raise ValueError(
                f"Invalid transform for child {child_id!r}: {exc}"
            ) from exc
        imported = cq.importers.importStep(child["step_path"])
        assembly.add(
            imported,
            name=child_id,
            loc=child_loc,
        )
    step_path = Path(request["step_path"])
    export_step(assembly, step_path)
    return {"step_path": str(step_path), "node_id": request["node_id"]}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True, type=Path)
    args = parser.parse_args()
    try:
        request = json.loads(args.request.read_text(encoding="utf-8"))
        operation = request.get("operation")
        if operation == "build":
            result = build(request)
        elif operation == "assemble":
            result = assemble(request)
        else:
            raise ValueError(f"Unknown operation {operation!r}")
        print(json.dumps(result))
        return 0
    except Exception:
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
