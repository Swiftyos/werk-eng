"""Independent GLB/STEP checks for the revision A offline DRAFT assembly."""
from __future__ import annotations

import json
import struct
from pathlib import Path

import cadquery as cq
import yaml

ROOT = Path(__file__).resolve().parents[1]
GLB = ROOT / "artifacts/latest/pi4_ink_cover.glb"
STEP = ROOT / "artifacts/pi4_ink_cover.step"
OUT = ROOT / "evidence/cad"
OUT.mkdir(parents=True, exist_ok=True)
EXPECTED = {
    "P-000_desk", "P-001_pi_board", "P-001_gpio_header",
    "P-001_right_connector_keepout", "P-001_bottom_connector_keepout",
    "P-001_wireless_keepout", "P-002_hat_board",
    "P-002_gpio_socket_keepout", "P-002_component_keepout",
    "P-002_battery_header_keepout", "P-002_fpc_connector_keepout",
    "P-003_display_panel", "P-003_active_area", "P-003_fpc_envelope",
    "P-100_cover", "P-120_spacer_1", "P-120_spacer_2",
    "P-120_spacer_3", "P-120_spacer_4", "P-120_spacer_5",
    "P-120_spacer_6", "P-130_bolt_1", "P-130_bolt_2",
    "P-130_bolt_3", "P-130_bolt_4", "P-200_enclosure_base",
    "P-250_insert_pi_1", "P-250_insert_pi_2",
    "P-250_insert_wall_1", "P-250_insert_wall_2",
}
EXPECTED = {child["id"] for child in yaml.safe_load((ROOT / "spine.yaml").read_text())["root"]["children"]}


def glb_report() -> dict:
    data = GLB.read_bytes()
    magic, version, total = struct.unpack_from("<4sII", data, 0)
    assert magic == b"glTF" and version == 2 and total == len(data)
    json_len, chunk_type = struct.unpack_from("<I4s", data, 12)
    assert chunk_type == b"JSON"
    doc = json.loads(data[20:20 + json_len])
    nodes = [n for n in doc.get("nodes", []) if "mesh" in n]
    names = {n.get("name", "") for n in nodes}
    assert len(nodes) == len(EXPECTED), f"Expected {len(EXPECTED)} mesh bodies, found {len(nodes)}"
    assert names == EXPECTED, f"Body mismatch: missing={EXPECTED-names}, extra={names-EXPECTED}"
    meshes = doc["meshes"]
    accessors = doc["accessors"]
    cover_node = next(n for n in nodes if n.get("name") == "P-100_cover")
    mesh = meshes[cover_node["mesh"]]
    positions = [accessors[p["attributes"]["POSITION"]] for p in mesh["primitives"]]
    raw_min = [min(a["min"][i] for a in positions) for i in range(3)]
    raw_max = [max(a["max"][i] for a in positions) for i in range(3)]
    raw_size = [raw_max[i] - raw_min[i] for i in range(3)]
    scale = 1000.0 if raw_size[0] < 10 else 1.0
    minimum = [v * scale for v in raw_min]
    maximum = [v * scale for v in raw_max]
    size = [v * scale for v in raw_size]
    assert abs(size[0] - 100.0) <= 0.05, size
    assert abs(size[1] - 70.0) <= 0.05, size
    assert abs(minimum[2] - 18.9) <= 0.05, minimum
    assert abs(maximum[2] - 22.9) <= 0.05, maximum
    return {
        "mesh_body_count": len(nodes),
        "body_names_match": True,
        "fastener_assembly_count": len([n for n in names if n.startswith("P-130_bolt_")]),
        "spacer_count": len([n for n in names if n.startswith("P-120_spacer_")]),
        "insert_count": len([n for n in names if n.startswith("P-250_insert_")]),
        "cover_bbox_mm": {"min": minimum, "max": maximum, "size": size},
        "cover_measurements_pass": True,
    }


def step_report(path: Path) -> dict:
    model = cq.importers.importStep(str(path))
    solids = model.solids().vals()
    assert len(solids) == len(EXPECTED), f"Expected {len(EXPECTED)} STEP solids, found {len(solids)}"
    invalid = [i for i, solid in enumerate(solids) if not solid.isValid()]
    assert not invalid, f"Invalid STEP solids: {invalid}"
    boxes = [solid.BoundingBox() for solid in solids]
    covers = [box for box in boxes if abs(box.xlen - 100.0) <= 0.05 and abs(box.ylen - 70.0) <= 0.05 and abs(box.zmin - 18.9) <= 0.05 and abs(box.zmax - 22.9) <= 0.05]
    assert len(covers) == 1, f"Expected one cover envelope, found {len(covers)}"
    cover = covers[0]
    assert abs(cover.zmin - 18.9) <= 0.05, cover.zmin
    assert abs(cover.zmax - 22.9) <= 0.05, cover.zmax
    return {
        "solid_count": len(solids),
        "all_solids_valid": True,
        "cover_bbox_mm": {
            "min": [cover.xmin, cover.ymin, cover.zmin],
            "max": [cover.xmax, cover.ymax, cover.zmax],
            "size": [cover.xlen, cover.ylen, cover.zlen],
        },
        "cover_measurements_pass": True,
    }


report = {
    "revision": "A",
    "status": "offline DRAFT; independent export checks only, not fit validation",
    "glb": glb_report(),
    "step_original": step_report(STEP),
}
roundtrip = OUT / "roundtrip.step"
cq.exporters.export(cq.importers.importStep(str(STEP)), str(roundtrip))
report["step_roundtrip"] = step_report(roundtrip)
report["open_exceptions"] = [
    "Per-part STEP exports not run",
    "HAT+ mounting and assembled stack unverified",
    "FPC bend and alignment tolerance unverified",
    "RF keepout and thermal performance unverified",
    "No physical fit, load, electrical or environmental test run",
]
(OUT / "verification.json").write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps(report, indent=2))
