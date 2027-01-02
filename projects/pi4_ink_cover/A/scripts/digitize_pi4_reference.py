"""Digitize the controlled Raspberry Pi 4 drawing into traceable envelopes."""
from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "evidence/supplier"
ORIGIN_X, ORIGIN_Y = 310.0, 542.0
SCALE_X, SCALE_Y = 12.10, 12.16
BOARD_W, BOARD_H = 85.0, 56.0

# ID, pixel bbox (x0,y0,x1,y1), absolute Z top in the drawing, Z basis, note.
BODIES = [
    ("P-001_gpio_header", (396, 554, 1013, 617), 8.5, "drawing label Z=8.5", "40-pin GPIO header"),
    ("P-001_right_connector_keepout", (1164, 815, 1341, 975), 16.0, "drawing label Z=16.0", "upper right connector stack"),
    ("P-001_right_lower_connector", (1162, 1032, 1341, 1192), 16.0, "drawing label Z=16.0", "lower right connector stack"),
    ("P-001_bottom_connector_keepout", (394, 1142, 828, 1222), 3.2, "maximum label in grouped front-left contours", "grouped microSD/USB/HDMI front-left envelopes"),
    ("P-001_av_connector_keepout", (874, 1070, 1008, 1222), 6.0, "drawing label Z=6.0", "front-right AV connector envelope"),
    ("P-001_wireless_keepout", (393, 679, 520, 783), 4.0, "ASSUMED: no module-height label", "wireless module outline; height is not controlled"),
    ("P-001_soc_keepout", (574, 737, 757, 919), 2.4, "drawing label Z=2.4", "processor package outline"),
    ("P-001_ram_keepout", (783, 737, 924, 919), 2.4, "ASSUMED: same package height as SoC; no label", "memory package outline"),
    ("P-001_controller_keepout", (983, 882, 1081, 980), 3.0, "ASSUMED: no package-height label", "controller package outline"),
    ("P-001_left_upper_connector", (329, 746, 378, 919), 5.5, "drawing label Z=5.5", "upper left display/camera connector"),
    ("P-001_left_lower_connector", (329, 950, 383, 1100), 5.5, "drawing label Z=5.5; lower contour manually read", "lower left display/camera connector"),
]


def mm_bbox(pixel):
    x0, y0, x1, y1 = pixel
    return [
        round((x0 - ORIGIN_X) / SCALE_X, 4),
        round(BOARD_H - (y1 - ORIGIN_Y) / SCALE_Y, 4),
        round((x1 - ORIGIN_X) / SCALE_X, 4),
        round(BOARD_H - (y0 - ORIGIN_Y) / SCALE_Y, 4),
    ]


bodies = []
for body_id, pixel, z_top, z_basis, note in BODIES:
    bodies.append({
        "id": body_id,
        "pixel_bbox": list(pixel),
        "mm_bbox": mm_bbox(pixel),
        "z_bottom_drawing": 1.6,
        "z_top_drawing": z_top,
        "z_basis": z_basis,
        "note": note,
    })

# Detected mounting-hole centers in top-left, top-right, bottom-left, bottom-right order.
detected = [(354, 586), (1055, 586), (354, 1179), (1055, 1179)]
model_holes = [(3.5, 52.5), (61.5, 52.5), (3.5, 3.5), (61.5, 3.5)]
residuals = []
for (px, py), (x, y) in zip(detected, model_holes):
    expected_x = ORIGIN_X + x * SCALE_X
    expected_y = ORIGIN_Y + (BOARD_H - y) * SCALE_Y
    residuals.append({
        "model_hole_mm": [x, y],
        "detected_pixel": [px, py],
        "expected_pixel": [round(expected_x, 3), round(expected_y, 3)],
        "error_mm": [round((px - expected_x) / SCALE_X, 4), round((py - expected_y) / SCALE_Y, 4)],
    })
max_error = max(max(abs(v) for v in row["error_mm"]) for row in residuals)
report = {
    "source": "RP-008343-DS-1 Raspberry Pi 4 mechanical drawing",
    "source_file": "RP-008343-DS-1-raspberry-pi-4-mechanical-drawing.pdf",
    "method": "Raster contour digitization calibrated to board outline and four mounting holes",
    "origin_pixel": [ORIGIN_X, ORIGIN_Y],
    "scale_px_per_mm": [SCALE_X, SCALE_Y],
    "board_mm": [BOARD_W, BOARD_H],
    "mounting_hole_residuals": residuals,
    "max_mounting_hole_error_mm": round(max_error, 4),
    "estimated_raster_uncertainty_mm": 0.2,
    "limitations": [
        "Digitized envelopes are not a new controlled supplier drawing and not a full detailed Pi CAD model.",
        "The October 2026 product brief calls its physical dimensions approximate/reference only.",
        "Unlabeled package heights are explicit assumptions, not supplier ratings.",
        "Connector cable bend radii, antenna keepouts and manufacturing tolerances remain unverified.",
    ],
    "bodies": bodies,
}
(OUT / "pi4-digitized-envelopes.json").write_text(json.dumps(report, indent=2) + "\n")
lines = [
    "# Raspberry Pi 4 drawing digitization",
    "",
    "Source: RP-008343-DS-1, calibrated at origin pixel (310, 542), scale 12.10 × 12.16 px/mm.",
    f"Maximum mounting-hole residual: **{max_error:.4f} mm**. Estimated raster uncertainty: **±0.2 mm**.",
    "",
    "The envelopes are traceable raster measurements, not a full supplier CAD model. Unlabeled heights are assumptions. Connector cable bends, antenna keepouts and manufacturing tolerances remain open.",
    "",
    "| Body | Pixel bbox | Millimetre bbox (x0,y0,x1,y1) | Z top | Basis |",
    "|---|---|---|---|---|",
]
for body in bodies:
    lines.append(f"| {body['id']} | {body['pixel_bbox']} | {body['mm_bbox']} | {body['z_top_drawing']} | {body['z_basis']} |")
(OUT / "pi4-digitization.md").write_text("\n".join(lines) + "\n")
print(json.dumps({"bodies": len(bodies), "max_mounting_hole_error_mm": max_error, "output": str(OUT / 'pi4-digitized-envelopes.json')}, indent=2))
