"""Regression tests for CAD viewport tessellation and shading quality."""

from __future__ import annotations

import asyncio
import json
import math
from pathlib import Path
from typing import Any

import pytest
from eng_core.adapters.solidcraft_runner import SolidCraftMcpSession
from eng_core.exporters.gltf import _creased_mesh, export_gltf
from eng_core.geometry import BuiltNode, Geometry
from eng_core.models import Node, NodeKind


def test_cadquery_viewport_mesh_is_fine_and_unit_independent() -> None:
    import cadquery as cq
    from eng_core.adapters.cadquery_runner import mesh_result

    def cylinder(radius: float, height: float) -> Any:
        return cq.Workplane("XY").circle(radius).extrude(height)

    coarse = mesh_result(
        cylinder(10, 5),
        "mm",
        relative_tolerance=0.15,
        angular_tolerance=0.1,
    )
    fine_mm = mesh_result(cylinder(10, 5), "mm")
    fine_cm = mesh_result(cylinder(1, 0.5), "cm")

    assert len(fine_mm["triangles"]) > 2 * len(coarse["triangles"])
    assert len(fine_cm["triangles"]) == len(fine_mm["triangles"])
    assert len(fine_cm["vertices"]) == len(fine_mm["vertices"])


def test_solidcraft_viewport_export_uses_size_relative_fine_quality(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = object.__new__(SolidCraftMcpSession)
    captured: dict[str, Any] = {}

    async def fake_object_tool(tool: str, params: dict[str, Any]) -> dict[str, Any]:
        captured["tool"] = tool
        captured["params"] = params
        return {"ok": True}

    monkeypatch.setattr(session, "_object_tool", fake_object_tool)
    result = asyncio.run(session.export_stl(Path("preview.stl")))

    assert result == {"ok": True}
    assert captured["tool"] == "export"
    assert captured["params"]["format"] == "stl"
    assert captured["params"]["quality"] == "finest"
    assert "chord" not in captured["params"]

    glb_result = asyncio.run(session.export_glb(Path("preview.glb")))
    assert glb_result == {"ok": True}
    assert captured["tool"] == "export"
    assert captured["params"]["format"] == "glb"
    assert captured["params"]["quality"] == "finest"


def _two_face_geometry(last_vertex: tuple[float, float, float]) -> Geometry:
    return Geometry(
        vertices=[
            (0.0, 0.0, 0.0),
            (1.0, 0.0, 0.0),
            (0.0, 1.0, 0.0),
            last_vertex,
        ],
        triangles=[(0, 1, 2), (0, 1, 3)],
    )


def test_gltf_normals_smooth_curves_but_split_sharp_creases(
    tmp_path: Path,
) -> None:
    angle = math.radians(30)
    smooth = _two_face_geometry((0.0, math.cos(angle), math.sin(angle)))
    smooth_positions, smooth_normals, _ = _creased_mesh(smooth)

    assert len(smooth_positions) == 4
    assert len(smooth_normals) == len(smooth_positions)
    assert all(
        math.sqrt(sum(component * component for component in normal))
        == pytest.approx(1.0)
        for normal in smooth_normals
    )

    sharp = _two_face_geometry((0.0, 0.0, 1.0))
    built = BuiltNode(node=Node(id="sharp", kind=NodeKind.PART), geometry=sharp)
    path = tmp_path / "sharp.gltf"
    export_gltf(built, path, run_id="run", spine_sha256="abc")
    document = json.loads(path.read_text(encoding="utf-8"))
    primitive = document["meshes"][0]["primitives"][0]
    position_accessor = document["accessors"][primitive["attributes"]["POSITION"]]
    normal_accessor = document["accessors"][primitive["attributes"]["NORMAL"]]

    # Four positions become six corners: the two shared edge vertices need
    # independent normals for the perpendicular faces.
    assert position_accessor["count"] == 6
    assert normal_accessor["count"] == 6


def test_gltf_preserves_exact_brep_normals_and_per_part_pbr_materials(
    tmp_path: Path,
) -> None:
    geom = Geometry(
        vertices=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
        triangles=[(0, 1, 2)],
        normals=[(0.0, 0.0, 1.0), (0.0, 0.0, 1.0), (0.0, 0.0, 1.0)],
    )
    alu = BuiltNode(
        node=Node(
            id="frame",
            kind=NodeKind.PART,
            parameters={"material": "6061-T6 aluminum"},
        ),
        geometry=geom,
    )
    cf = BuiltNode(
        node=Node(
            id="arm",
            kind=NodeKind.PART,
            parameters={"material": "PA6-CF"},
        ),
        geometry=geom,
    )
    root = BuiltNode(
        node=Node(id="drone", kind=NodeKind.ASSEMBLY),
        geometry=None,
        children=[alu, cf],
    )
    path = tmp_path / "drone.gltf"
    export_gltf(root, path, run_id="run", spine_sha256="abc")
    document = json.loads(path.read_text(encoding="utf-8"))

    materials = {m["name"]: m["pbrMetallicRoughness"] for m in document["materials"]}
    assert "6061-T6 aluminum" in materials
    assert "PA6-CF" in materials
    assert materials["6061-T6 aluminum"]["metallicFactor"] > 0.7
    assert materials["PA6-CF"]["metallicFactor"] < 0.2
    assert materials["PA6-CF"]["baseColorFactor"][0] < 0.2
