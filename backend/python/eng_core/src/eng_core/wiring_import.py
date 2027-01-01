"""Resolve physical wiring geometry without writing back to the project.

Example YAML (paths relative to project_dir):

    physical:
      imports:
        - pcb: electronics/board.kicad_pcb
          refs: [J1, J2]
          offset_mm: [-10, -20, 4]
        - assembly: runs/case.mesh.json
          id: case
      ports:
        J1.1: {position_mm: [0, 0, 8]}

Each entry takes one path and optional offset_mm (XYZ translation, default zero).
PCB coordinates retain KiCad's +Y down; Z is the board plane, direction is the
footprint side normal, not a measured connector exit. Omit refs for all numbered
pads. First occurrence wins for repeated pad numbers; explicit ports replace
inferred records. Assembly JSON takes a parts list (id/name, bbox or bounds),
SolidCraft bodies (also under measure), or one SolidCraft/CadQuery mesh with
bounds (id defaults to file stem). Boxes are assembly-aligned min/max XYZ or
x/y/z intervals, length_unit mm (default), cm, m or in. Use one entry per
local mesh with offset_mm for placement. Imported boxes follow explicit ones.
"""

from __future__ import annotations

import json
import math
from copy import deepcopy
from pathlib import Path
from typing import Any

from .adapters.runtime import safe_project_path
from .eda import _children, _first_child, _props_map, parse_sexpr


def _xyz(value: Any) -> list[float]:
    if (
        not isinstance(value, list)
        or len(value) != 3
        or not all(type(v) in (int, float) and math.isfinite(v) for v in value)
    ):
        raise ValueError("Expected three finite XYZ coordinates")
    return [float(v) for v in value]


def _at(node: list[Any]) -> tuple[float, float, float]:
    at = _first_child(node, "at")
    if not at or len(at) < 3:
        raise ValueError("Missing KiCad placement (at x y [angle])")
    return float(at[1]), float(at[2]), float(at[3]) if len(at) > 3 else 0.0


def _pads(text: str, refs: Any, offset: list[float]) -> dict[str, Any]:
    trees = parse_sexpr(text)
    if (
        len(trees) != 1
        or not isinstance(trees[0], list)
        or trees[0][:1] != ["kicad_pcb"]
    ):
        raise ValueError("Expected KiCad PCB")
    if refs is not None and not (
        isinstance(refs, list) and all(isinstance(r, str) for r in refs)
    ):
        raise ValueError("refs must be a list of reference strings")
    board = trees[0]
    nets = {n[1]: n[2] for n in _children(board, "net") if len(n) >= 3}
    ports: dict[str, Any] = {}
    for fp in _children(board, "footprint") + _children(board, "module"):
        ref = _props_map(fp).get("Reference")
        if not ref or (refs is not None and ref not in refs):
            continue
        x, y, angle = _at(fp)
        c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
        back = _first_child(fp, "layer") == ["layer", "B.Cu"]
        for pad in _children(fp, "pad"):
            if len(pad) < 3 or not pad[1] or pad[2] == "np_thru_hole":
                continue
            # KiCad stores back-side pads already flipped in footprint space.
            u, v, _ = _at(pad)
            position = [
                x + c * u + s * v + offset[0],
                y - s * u + c * v + offset[1],
                offset[2],
            ]
            port: dict[str, Any] = {
                "position_mm": _xyz(position),
                "direction": [0, 0, -1 if back else 1],
            }
            net = _first_child(pad, "net")
            if net and len(net) >= 2:
                name = net[2] if len(net) >= 3 else nets.get(net[1], net[1])
                if name:
                    port["net"] = str(name)
            ports.setdefault(f"{ref}.{pad[1]}", port)
    return ports


def _boxes(text: str, default_id: str, offset: list[float]) -> list[dict[str, Any]]:
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("Expected assembly JSON object")
    root = data.get("measure", data)
    if not isinstance(root, dict):
        raise ValueError("Invalid assembly measurement")
    parts = root.get("parts", root.get("bodies", [root]))
    if not isinstance(parts, list) or not parts:
        raise ValueError("Expected nonempty assembly parts or bodies")
    boxes = []
    for index, part in enumerate(parts):
        if not isinstance(part, dict):
            raise ValueError("Expected assembly part object")
        unit = part.get("length_unit", root.get("length_unit", "mm"))
        scale = {"mm": 1, "cm": 10, "m": 1000, "in": 25.4}.get(unit)
        if scale is None:
            raise ValueError(f"Unsupported assembly length_unit: {unit}")
        fallback = default_id if len(parts) == 1 else f"{default_id}_{index}"
        name = str(part.get("id") or part.get("name") or fallback)
        box = part.get("bbox", part.get("bounds", part))
        if not isinstance(box, dict):
            raise ValueError(f"Invalid bounds for {name}")
        if all(isinstance(box.get(a), list) and len(box[a]) == 2 for a in "xyz"):
            box = {
                key: [box[a][i] for a in "xyz"] for i, key in enumerate(("min", "max"))
            }
        corners = []
        for key in ("min", "max"):
            values = _xyz(box.get(key))
            corners.append(
                _xyz([v * scale + d for v, d in zip(values, offset, strict=True)])
            )
        lo, hi = corners
        if any(a > b for a, b in zip(lo, hi, strict=True)):
            raise ValueError(f"Inverted bounds for {name}")
        boxes.append({"id": name, "min": lo, "max": hi})
    return boxes


def import_geometry(document: dict[str, Any], project_dir: Path) -> dict[str, Any]:
    """Return an independent copy; no project access without physical.imports."""
    result = deepcopy(document)
    physical = result.get("physical")
    if not isinstance(physical, dict) or "imports" not in physical:
        return result
    imports = physical["imports"]
    if not isinstance(imports, list):
        raise ValueError("physical.imports must be a list")
    for entry in imports:
        if not isinstance(entry, dict) or ("pcb" in entry) == ("assembly" in entry):
            raise ValueError(
                "Each physical import needs exactly one pcb or assembly path"
            )
        pcb = "pcb" in entry
        allowed = {"pcb", "refs"} if pcb else {"assembly", "id"}
        if set(entry) - allowed - {"offset_mm"}:
            raise ValueError("Unknown physical import option")
        offset = _xyz(entry.get("offset_mm", [0, 0, 0]))
        path = safe_project_path(project_dir, entry["pcb" if pcb else "assembly"])
        if (
            path.suffix.lower() != (".kicad_pcb" if pcb else ".json")
            or not path.is_file()
        ):
            raise ValueError("Expected project .kicad_pcb or assembly .json file")
        text = path.read_text(encoding="utf-8")
        if pcb:
            ports = physical.setdefault("ports", {})
            if not isinstance(ports, dict):
                raise ValueError("physical.ports must be a mapping")
            for key, port in _pads(text, entry.get("refs"), offset).items():
                ports.setdefault(key, port)
        else:
            obstacles = physical.setdefault("obstacles", [])
            if not isinstance(obstacles, list):
                raise ValueError("physical.obstacles must be a list")
            obstacles.extend(_boxes(text, entry.get("id", path.stem), offset))
    return result
