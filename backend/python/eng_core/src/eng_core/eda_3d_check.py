"""Automated 3D physical sanity checks for KiCad PCBs (connector direction, 3D collisions, Z-envelope)."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

from .adapters.kicad_adapter import summarize_kicad_diagnostics
from .adapters.runtime import safe_project_path
from .eda import inspect_pcb


def _estimate_component_box_mm(fp: dict[str, Any]) -> tuple[float, float, float, float, float, bool]:
    """Return (dx_min, dx_max, dy_min, dy_max, z_height_mm, is_edge_mount) in footprint-local coords."""
    low = f"{fp.get('footprint', '')} {fp.get('value', '')} {fp.get('ref', '')}".lower()
    if "mountinghole" in low or str(fp.get("ref", "")).upper().startswith("H"):
        return (-2.5, 2.5, -2.5, 2.5, 0.2, False)
    if "sma" in low or "coax" in low:
        # Amphenol 132289 EdgeMount: launch legs at -2.2..0, barrel extending 0..+15.24 along +X
        return (-2.2, 15.2, -4.7, 4.7, 7.9, True)
    if "jst" in low or "conn_01x" in low or "header" in low:
        n_pins = max(2, int(fp.get("pad_count") or 3))
        return (-2.4, (n_pins - 1) * 2.5 + 2.4, -3.4, 2.4, 7.0, False)
    if "sot-89" in low:
        return (-2.25, 1.75, -2.25, 2.25, 1.52, False)
    if "qfn" in low or "soic" in low or str(fp.get("ref", "")).upper().startswith("U"):
        return (-2.5, 2.5, -2.5, 2.5, 1.6, False)
    return (-0.9, 0.9, -0.5, 0.5, 0.9, False)


def _world_aabb(
    cx: float,
    cy: float,
    rot_deg: float,
    lx0: float,
    lx1: float,
    ly0: float,
    ly1: float,
) -> tuple[float, float, float, float]:
    rad = math.radians(rot_deg)
    c = math.cos(rad)
    s = math.sin(rad)
    corners = [(lx0, ly0), (lx1, ly0), (lx1, ly1), (lx0, ly1)]
    # KiCad rotation is CCW in Y-down -> wx = cx + lx*c + ly*s, wy = cy - lx*s + ly*c
    wxs = [cx + lx * c + ly * s for lx, ly in corners]
    wys = [cy - lx * s + ly * c for lx, ly in corners]
    return (min(wxs), max(wxs), min(wys), max(wys))


def check_pcb_3d_sanity(
    project_dir: str | Path,
    pcb_path: str,
    *,
    max_z_mm: float | None = None,
) -> dict[str, Any]:
    """Run 3D physical sanity checks on a KiCad PCB:
    1. Edge-mount connectors must sit on a board edge and project OUTWARD past Edge.Cuts.
    2. No two 3D component bodies on the same layer may overlap.
    3. All components must fit within optional max_z_mm cavity clearance.
    """
    root = Path(project_dir).resolve()
    target = safe_project_path(root, pcb_path)
    if not target.is_file():
        raise FileNotFoundError(f"KiCad PCB not found: {pcb_path}")

    info = inspect_pcb(target)
    outline = info.get("outline_mm")
    diagnostics: list[dict[str, Any]] = []
    boxes: list[tuple[dict[str, Any], tuple[float, float, float, float], float]] = []
    peak_z = 0.0

    for fp in info.get("footprints", []):
        ref = str(fp.get("ref", ""))
        cx = float(fp["pos_mm"]["x"])
        cy = float(fp["pos_mm"]["y"])
        rot = float(fp.get("rotation_deg", 0.0))
        lx0, lx1, ly0, ly1, z_h, is_edge = _estimate_component_box_mm(fp)
        peak_z = max(peak_z, z_h)
        aabb = _world_aabb(cx, cy, rot, lx0, lx1, ly0, ly1)
        boxes.append((fp, aabb, z_h))

        # 1. Edge-mount connector orientation check
        if is_edge and outline:
            ox = float(outline["origin_x_mm"])
            oy = float(outline["origin_y_mm"])
            ow = float(outline["width_mm"])
            oh = float(outline["height_mm"])
            # Local +X barrel tip in world coords
            rad = math.radians(rot)
            tip_x = cx + 12.0 * math.cos(rad)
            tip_y = cy - 12.0 * math.sin(rad)
            tip_outside = (
                tip_x < ox - 1.0
                or tip_x > ox + ow + 1.0
                or tip_y < oy - 1.0
                or tip_y > oy + oh + 1.0
            )
            if not tip_outside:
                diagnostics.append(
                    {
                        "source": "eda_3d",
                        "type": "edge_connector_inward",
                        "severity": "error",
                        "description": (
                            f"Edge-mount connector {ref} at ({cx:g}, {cy:g}) rot={rot:g} deg "
                            f"projects INWARD across the PCB (tip at ({tip_x:.1f}, {tip_y:.1f})) "
                            "instead of outward past Edge.Cuts."
                        ),
                        "items": [
                            {
                                "description": f"Footprint {ref} on {fp.get('layer', 'F.Cu')}",
                                "pos_mm": {"x": cx, "y": cy},
                                "layer": str(fp.get("layer", "F.Cu")),
                            }
                        ],
                    }
                )

        # 3. Z-height cavity check
        if max_z_mm is not None and z_h > max_z_mm:
            diagnostics.append(
                {
                    "source": "eda_3d",
                    "type": "z_height_exceeded",
                    "severity": "error",
                    "description": f"Component {ref} height {z_h:.2f} mm exceeds cavity limit {max_z_mm:.2f} mm.",
                    "items": [
                        {
                            "description": f"Footprint {ref}",
                            "pos_mm": {"x": cx, "y": cy},
                            "layer": str(fp.get("layer", "F.Cu")),
                        }
                    ],
                }
            )

    # 2. Pairwise 3D AABB collision check on same layer
    for i in range(len(boxes)):
        fp_a, a, _ = boxes[i]
        ref_a = str(fp_a.get("ref", ""))
        if ref_a.upper().startswith("H"):
            continue
        for j in range(i + 1, len(boxes)):
            fp_b, b, _ = boxes[j]
            ref_b = str(fp_b.get("ref", ""))
            if ref_b.upper().startswith("H"):
                continue
            if fp_a.get("layer") != fp_b.get("layer"):
                continue
            # Require at least 0.15 mm overlap in both X and Y to avoid touching-edge false positives
            ox_ov = min(a[1], b[1]) - max(a[0], b[0])
            oy_ov = min(a[3], b[3]) - max(a[2], b[2])
            if ox_ov > 0.15 and oy_ov > 0.15:
                diagnostics.append(
                    {
                        "source": "eda_3d",
                        "type": "component_3d_collision",
                        "severity": "error",
                        "description": (
                            f"3D body collision between {ref_a} and {ref_b} on {fp_a.get('layer')} "
                            f"(overlap {ox_ov:.2f} x {oy_ov:.2f} mm)."
                        ),
                        "items": [
                            {"description": f"Footprint {ref_a}", "pos_mm": fp_a["pos_mm"]},
                            {"description": f"Footprint {ref_b}", "pos_mm": fp_b["pos_mm"]},
                        ],
                    }
                )

    summary = summarize_kicad_diagnostics(diagnostics, max_items=50)
    err_count = sum(1 for d in diagnostics if d["severity"] == "error")
    warn_count = sum(1 for d in diagnostics if d["severity"] == "warning")
    return {
        "pcb": pcb_path,
        "ok": err_count == 0,
        "error_count": err_count,
        "warning_count": warn_count,
        "peak_z_mm": round(peak_z, 3),
        **summary,
    }
