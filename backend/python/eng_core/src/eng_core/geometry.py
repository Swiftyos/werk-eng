"""Small, solver-neutral geometry exchange types used between adapters."""

from __future__ import annotations

import math
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from .models import Node, Transform
from .units import as_quantity, ureg


def _float_triple(values: Iterable[float]) -> tuple[float, float, float]:
    x, y, z = values
    return (float(x), float(y), float(z))


def _int_triple(values: Iterable[int]) -> tuple[int, int, int]:
    x, y, z = values
    return (int(x), int(y), int(z))


def json_value(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json", exclude_none=True)
    if isinstance(value, dict):
        return {str(key): json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_value(item) for item in value]
    return value


@dataclass
class Geometry:
    vertices: list[tuple[float, float, float]]
    triangles: list[tuple[int, int, int]]
    length_unit: str = "mm"
    volume: float | None = None
    volume_unit: str | None = None
    normals: list[tuple[float, float, float]] | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "vertices": [list(vertex) for vertex in self.vertices],
            "triangles": [list(triangle) for triangle in self.triangles],
            "length_unit": self.length_unit,
            "volume": self.volume,
            "volume_unit": self.volume_unit or f"{self.length_unit}**3",
        }
        if self.normals is not None:
            payload["normals"] = [list(normal) for normal in self.normals]
        return payload

    @classmethod
    def from_dict(cls, value: dict[str, Any]) -> Geometry:
        unit = str(value.get("length_unit", "mm"))
        raw_normals = value.get("normals")
        normals = (
            [_float_triple(normal) for normal in raw_normals]
            if isinstance(raw_normals, list)
            else None
        )
        return cls(
            vertices=[_float_triple(vertex) for vertex in value.get("vertices", [])],
            triangles=[
                _int_triple(triangle) for triangle in value.get("triangles", [])
            ],
            length_unit=unit,
            volume=value.get("volume"),
            volume_unit=value.get("volume_unit"),
            normals=normals,
        )

    def read(self, path: Path) -> Geometry:
        import json

        return self.from_dict(json.loads(path.read_text(encoding="utf-8")))

    def write(self, path: Path) -> None:
        import json

        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.to_dict(), indent=2) + "\n", encoding="utf-8")

    def converted(self, unit: str) -> Geometry:
        factor = ureg.Quantity(1, self.length_unit).to(unit).magnitude
        volume = self.volume
        volume_unit = self.volume_unit or f"{self.length_unit}**3"
        if volume is not None:
            volume = float(
                ureg.Quantity(float(volume), volume_unit).to(f"{unit}**3").magnitude
            )
            volume_unit = f"{unit}**3"
        return Geometry(
            vertices=[
                (
                    float(vertex[0] * factor),
                    float(vertex[1] * factor),
                    float(vertex[2] * factor),
                )
                for vertex in self.vertices
            ],
            triangles=list(self.triangles),
            length_unit=unit,
            volume=volume,
            volume_unit=volume_unit,
            normals=list(self.normals) if self.normals is not None else None,
        )

    def transformed(self, transform: Transform, unit: str = "mm") -> Geometry:
        result = self.converted(unit)
        translation = (0.0, 0.0, 0.0)
        if transform.translation is not None:
            translation = (
                float(as_quantity(transform.translation.x).to(unit).magnitude),
                float(as_quantity(transform.translation.y).to(unit).magnitude),
                float(as_quantity(transform.translation.z).to(unit).magnitude),
            )
        angle = 0.0
        axis = (0.0, 0.0, 1.0)
        if transform.rotation is not None:
            angle = math.radians(
                float(as_quantity(transform.rotation.angle).to("deg").magnitude)
            )
            raw_axis = (
                transform.rotation.axis.x,
                transform.rotation.axis.y,
                transform.rotation.axis.z,
            )
            length = math.sqrt(sum(component * component for component in raw_axis))
            if length == 0 and abs(angle) > 1e-12:
                raise ValueError("A nonzero rotation needs a nonzero axis")
            if length:
                axis = (
                    raw_axis[0] / length,
                    raw_axis[1] / length,
                    raw_axis[2] / length,
                )
        cosine = math.cos(angle)
        sine = math.sin(angle)
        ux, uy, uz = axis
        vertices = []
        for x, y, z in result.vertices:
            x *= transform.scale
            y *= transform.scale
            z *= transform.scale
            # Rodrigues rotation, followed by translation.
            rx = (
                x * cosine
                + (uy * z - uz * y) * sine
                + ux * (ux * x + uy * y + uz * z) * (1 - cosine)
            )
            ry = (
                y * cosine
                + (uz * x - ux * z) * sine
                + uy * (ux * x + uy * y + uz * z) * (1 - cosine)
            )
            rz = (
                z * cosine
                + (ux * y - uy * x) * sine
                + uz * (ux * x + uy * y + uz * z) * (1 - cosine)
            )
            vertices.append(
                (rx + translation[0], ry + translation[1], rz + translation[2])
            )
        normals: list[tuple[float, float, float]] | None = None
        if result.normals is not None and len(result.normals) == len(result.vertices):
            normals = []
            for nx, ny, nz in result.normals:
                rnx = (
                    nx * cosine
                    + (uy * nz - uz * ny) * sine
                    + ux * (ux * nx + uy * ny + uz * nz) * (1 - cosine)
                )
                rny = (
                    ny * cosine
                    + (uz * nx - ux * nz) * sine
                    + uy * (ux * nx + uy * ny + uz * nz) * (1 - cosine)
                )
                rnz = (
                    nz * cosine
                    + (ux * ny - uy * nx) * sine
                    + uz * (ux * nx + uy * ny + uz * nz) * (1 - cosine)
                )
                nlen = math.sqrt(rnx * rnx + rny * rny + rnz * rnz)
                if nlen > 0:
                    normals.append((rnx / nlen, rny / nlen, rnz / nlen))
                else:
                    normals.append((0.0, 0.0, 0.0))
        volume = (
            result.volume * (transform.scale**3) if result.volume is not None else None
        )
        return Geometry(
            vertices,
            list(result.triangles),
            unit,
            volume,
            result.volume_unit,
            normals=normals,
        )

    def combined(self, others: Iterable[Geometry]) -> Geometry:
        geometries = [self, *others]
        if not geometries:
            return Geometry([], [], self.length_unit)
        unit = geometries[0].length_unit
        converted = [geometry.converted(unit) for geometry in geometries]
        vertices: list[tuple[float, float, float]] = []
        triangles: list[tuple[int, int, int]] = []
        volumes = []
        for geometry in converted:
            offset = len(vertices)
            vertices.extend(geometry.vertices)
            triangles.extend(
                (
                    triangle[0] + offset,
                    triangle[1] + offset,
                    triangle[2] + offset,
                )
                for triangle in geometry.triangles
            )
            if geometry.volume is not None:
                volumes.append(geometry.volume)
        volume = sum(volumes) if len(volumes) == len(converted) and converted else None
        return Geometry(
            vertices,
            triangles,
            unit,
            volume,
            f"{unit}**3" if volume is not None else None,
        )

    def bounds(self) -> dict[str, tuple[float, float]]:
        if not self.vertices:
            return {axis: (0.0, 0.0) for axis in "xyz"}
        return {
            axis: (
                min(vertex[index] for vertex in self.vertices),
                max(vertex[index] for vertex in self.vertices),
            )
            for index, axis in enumerate("xyz")
        }


@dataclass
class BuiltNode:
    node: Node
    step_path: Path | None = None
    native_path: Path | None = None
    geometry: Geometry | None = None
    children: list[BuiltNode] = field(default_factory=list)

    def world_geometry(self) -> Geometry | None:
        own = self.geometry
        child_geometries = []
        for child in self.children:
            geometry = child.world_geometry()
            if geometry is not None:
                child_geometries.append(geometry.transformed(child.node.transform))
        if own is None and not child_geometries:
            return None
        if own is None:
            return child_geometries[0].combined(child_geometries[1:])
        return own.combined(child_geometries)
