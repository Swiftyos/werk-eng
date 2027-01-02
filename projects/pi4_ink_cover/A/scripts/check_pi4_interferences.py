"""Pairwise interference check for the revision A DRAFT assembly."""
from __future__ import annotations

import json
import struct
from itertools import combinations
from pathlib import Path

import cadquery as cq

ROOT = Path(__file__).resolve().parents[1]
GLB = ROOT / "artifacts/latest/pi4_ink_cover.glb"
STEP = ROOT / "artifacts/pi4_ink_cover.step"
OUT = ROOT / "evidence/cad/interferences.json"


def glb_bodies() -> dict[str, dict[str, list[float]]]:
    data = GLB.read_bytes()
    json_len, chunk_type = struct.unpack_from("<I4s", data, 12)
    assert chunk_type == b"JSON"
    doc = json.loads(data[20:20 + json_len])
    accessors = doc["accessors"]
    meshes = doc["meshes"]
    result = {}
    for node in doc["nodes"]:
        if "mesh" not in node:
            continue
        positions = [accessors[p["attributes"]["POSITION"]] for p in meshes[node["mesh"]]["primitives"]]
        raw_min = [min(a["min"][i] for a in positions) for i in range(3)]
        raw_max = [max(a["max"][i] for a in positions) for i in range(3)]
        # SolidCraft accessor values are mm; the root node handles m/Y-up conversion.
        scale = 1.0
        result[node["name"]] = {
            "min": [v * scale for v in raw_min],
            "max": [v * scale for v in raw_max],
        }
    return result


def box_tuple(box) -> tuple[list[float], list[float]]:
    return [box.xmin, box.ymin, box.zmin], [box.xmax, box.ymax, box.zmax]


def overlap(a: dict[str, list[float]], b: dict[str, list[float]]) -> bool:
    return all(a["min"][i] < b["max"][i] - 1e-7 and a["max"][i] > b["min"][i] + 1e-7 for i in range(3))


expected = glb_bodies()
model = cq.importers.importStep(str(STEP))
solids = model.solids().vals()
assert len(solids) == len(expected)
named = {}
mapping = {}
for solid in solids:
    minimum, maximum = box_tuple(solid.BoundingBox())
    candidates = []
    for name, box in expected.items():
        difference = max(abs(minimum[i] - box["min"][i]) for i in range(3))
        difference = max(difference, max(abs(maximum[i] - box["max"][i]) for i in range(3)))
        candidates.append((difference, name))
    difference, name = min(candidates)
    assert difference <= 0.02, f"Cannot match STEP solid to GLB body: {difference} mm"
    assert name not in named, f"Duplicate STEP match for {name}"
    named[name] = solid
    mapping[name] = {"bbox_difference_mm": difference}
assert set(named) == set(expected)

intentional_pairs = {
    tuple(sorted(("P-001_gpio_header", "P-002_gpio_socket_keepout"))),
    tuple(sorted(("P-002_fpc_connector_keepout", "P-003_fpc_envelope"))),
    tuple(sorted(("P-003_display_panel", "P-003_fpc_envelope"))),
    tuple(sorted(("P-002_battery_header_keepout", "P-002_component_keepout"))),
    tuple(sorted(("P-130_bolt_1", "P-250_insert_pi_1"))),
    tuple(sorted(("P-130_bolt_2", "P-250_insert_pi_2"))),
    tuple(sorted(("P-130_bolt_3", "P-250_insert_wall_1"))),
    tuple(sorted(("P-130_bolt_4", "P-250_insert_wall_2"))),
}
intentional = []
collisions = []
errors = []
checked = 0
for name_a, name_b in combinations(sorted(named), 2):
    a, b = named[name_a], named[name_b]
    box_a = {"min": box_tuple(a.BoundingBox())[0], "max": box_tuple(a.BoundingBox())[1]}
    box_b = {"min": box_tuple(b.BoundingBox())[0], "max": box_tuple(b.BoundingBox())[1]}
    if not overlap(box_a, box_b):
        continue
    checked += 1
    pair = tuple(sorted((name_a, name_b)))
    try:
        volume = a.intersect(b).Volume()
    except Exception as exc:
        errors.append({"pair": pair, "error": str(exc)})
        continue
    if volume <= 1e-6:
        continue
    record = {"pair": pair, "intersection_mm3": volume}
    if pair in intentional_pairs:
        intentional.append(record)
    else:
        collisions.append(record)

petg_names = [name for name in named if name.startswith(("P-100_cover", "P-200_enclosure_base", "P-120_spacer_"))]
petg_volume = sum(named[name].Volume() for name in petg_names)
petg_mass_g = petg_volume * 1.27 / 1000.0

report = {
    "revision": "A",
    "status": "DRAFT interference screen; not a tolerance or physical-fit validation",
    "named_body_mapping": mapping,
    "pairs_with_overlapping_bounding_boxes": checked,
    "intentional_mating_overlaps": intentional,
    "unintended_collisions": collisions,
    "intersection_errors": errors,
    "pass": not collisions and not errors,
    "petg_geometry_estimate": {
        "body_count": len(petg_names),
        "volume_mm3": petg_volume,
        "mass_g_at_1_27_g_cm3": petg_mass_g,
        "density_source": "backend/python/eng_core/src/eng_core/data/materials.yaml generic PETG density",
        "limitations": "Geometric estimate only; print infill, supports, insert mass and cost are not included."
    },
    "notes": [
        "Face-only contacts have zero intersection volume and are not collisions.",
        "GPIO and FPC mating overlaps are intentional and listed separately.",
        "The battery-header/component keepout overlap is a nested reference envelope, not two physical parts.",
        "Bolt/insert overlaps represent intentional thread engagement; actual thread ratings are unverified.",
        "Reference keepouts are approximate; a clear result does not verify supplier geometry.",
    ],
}
OUT.write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps({k: v for k, v in report.items() if k != "named_body_mapping"}, indent=2))
if collisions or errors:
    raise SystemExit(1)
