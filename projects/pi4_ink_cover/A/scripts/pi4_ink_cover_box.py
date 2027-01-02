"""Revision A full ventilated Raspberry Pi 4 e-ink enclosure, millimetres.

Offline DRAFT only. Pi XY datum is the supplier top-view lower-left; X points
 to USB/Ethernet, Y to GPIO and Z is up. Desk top Z = 0, Pi PCB bottom Z = 2.5.
Reference bodies are envelopes, not vendor CAD. HAT+ mounting, assembled height,
FPC bend, insert threads and RF keepout remain unverified.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Protocol

from pint import Quantity


class Design(Protocol):
    def call(self, command: str, **params: Any) -> dict[str, Any]: ...


PaintGroups = dict[tuple[str, float], list[str]]
ROOT = Path(__file__).resolve().parents[1]
PI_Z = 2.5
PI_MAX_Z = PI_Z + 16.0
PI_HOLES = [(3.5, 3.5), (61.5, 3.5), (3.5, 52.5), (61.5, 52.5)]
WALL_BOLTS = [(60.0, 60.0), (80.0, 60.0)]
COVER_BOLTS = [PI_HOLES[0], PI_HOLES[1], WALL_BOLTS[0], WALL_BOLTS[1]]


def _mm(parameters: dict[str, Quantity], key: str, fallback: float) -> float:
    value = parameters.get(key)
    return float(value.to("mm").magnitude) if value is not None else fallback


def _area(parameters: dict[str, Quantity], key: str, fallback: float) -> float:
    value = parameters.get(key)
    return float(value.to("mm^2").magnitude) if value is not None else fallback


def _rounded_area(width: float, height: float, radius: float) -> float:
    return width * height - (4 - math.pi) * radius * radius


class Builder:
    def __init__(self, design: Design) -> None:
        self.design = design
        self.paint: PaintGroups = {}
        self.sketch_count = 0

    def _paint(self, name: str, color: str, opacity: float) -> None:
        self.paint.setdefault((color, opacity), []).append(name)

    def box(self, name: str, corner: list[float], size: list[float], color: str, *, operation: str = "new", targets: list[str] | None = None, opacity: float = 1.0) -> None:
        kwargs: dict[str, Any] = {"corner": corner, "length": size[0], "width": size[1], "height": size[2], "operation": operation}
        if operation == "new":
            kwargs["body_name"] = name
        if targets is not None:
            kwargs["targets"] = targets
        self.design.call("solid.box", **kwargs)
        if operation == "new":
            self._paint(name, color, opacity)

    def cylinder(self, name: str, base: list[float], height: float, diameter: float, color: str, *, axis: str = "Z", operation: str = "new", targets: list[str] | None = None, opacity: float = 1.0) -> None:
        kwargs: dict[str, Any] = {"base": base, "axis": axis, "height": height, "diameter": diameter, "operation": operation}
        if operation == "new":
            kwargs["body_name"] = name
        if targets is not None:
            kwargs["targets"] = targets
        self.design.call("solid.cylinder", **kwargs)
        if operation == "new":
            self._paint(name, color, opacity)

    def rounded(self, name: str, center: tuple[float, float], size: tuple[float, float], radius: float, z: float, distance: float, color: str, *, operation: str = "new", targets: list[str] | None = None, opacity: float = 1.0, paint: bool = True, plane: dict[str, Any] | None = None) -> None:
        width, height = size
        if min(width, height, distance) <= 0 or not 0 < radius <= min(width, height) / 2:
            raise ValueError(f"Invalid rounded profile for {name}")
        self.sketch_count += 1
        sketch = f"sk_{self.sketch_count:03d}_{name}"
        plane_spec = plane or {"origin": [0, 0, z], "x_dir": [1, 0, 0], "y_dir": [0, 1, 0]}
        self.design.call("sketch.create", plane=plane_spec, name=sketch)
        self.design.call("sketch.rectangle.rounded", p0=[center[0] - width / 2, center[1] - height / 2], p1=[center[0] + width / 2, center[1] + height / 2], radius=radius, connect=False, sketch=sketch)
        self.design.call("sketch.finish")
        kwargs: dict[str, Any] = {"sketch": sketch, "distance": distance, "operation": operation}
        if operation == "new":
            kwargs.update(body_name=name, touching="one_body")
        if targets is not None:
            kwargs["targets"] = targets
        self.design.call("solid.extrude", **kwargs)
        if operation == "new" and paint:
            self._paint(name, color, opacity)

    def fillet(self, body: str, faces: list[list[float]], radius: float) -> None:
        self.design.call("solid.fillet", faces=faces, radius=radius, body=body)

    def loft(self, name: str, sections: list[dict[str, str]], color: str) -> None:
        self.design.call("solid.loft", sections=sections, operation="new", body_name=name)
        self._paint(name, color, 1.0)

    def finish(self) -> None:
        for (color, opacity), names in self.paint.items():
            self.design.call("appearance.assign", bodies=names, color=color, opacity=opacity)


def build(parameters: dict[str, Quantity], design: Design) -> None:
    cover_w = _mm(parameters, "cover_width", 100.0)
    cover_d = _mm(parameters, "cover_depth", 70.0)
    cover_t = _mm(parameters, "cover_thickness", 2.4)
    cover_bottom = _mm(parameters, "cover_bottom_z", 20.5)
    cover_r = _mm(parameters, "cover_corner_radius", 5.0)
    edge_r = _mm(parameters, "cover_edge_fillet", 0.6)
    alignment = _mm(parameters, "display_alignment_allowance", 0.0)
    clearance = _mm(parameters, "display_clearance", 1.0)
    hat_bottom = _mm(parameters, "hat_bottom_z", 11.0)
    display_bottom = _mm(parameters, "display_bottom_z", 17.9)
    fpc_r = _mm(parameters, "fpc_bend_radius", 2.0)
    spacer_d = _mm(parameters, "spacer_outer_diameter", 6.0)
    clearance_d = _mm(parameters, "fastener_clearance_diameter", 2.85)
    wall_t = _mm(parameters, "wall_thickness", 5.0)
    ventilation_target = _area(parameters, "ventilation_target_area", 3000.0)

    pi_top = PI_Z + 1.6
    hat_top = hat_bottom + 1.6
    display_top = display_bottom + 1.0
    cover_top = cover_bottom + cover_t
    lip_bottom = display_top
    lip_height = cover_bottom - lip_bottom
    window_w = 48.55 + 2 * (clearance + alignment)
    window_h = 23.7046 + 2 * (clearance + alignment)

    if not 85 <= cover_w <= 100 or not 56 <= cover_d <= 70:
        raise ValueError("Cover plan must remain within REQ-008 and contain the Pi")
    if cover_top > PI_MAX_Z + 30:
        raise ValueError("Cover exceeds the REQ-008 vertical envelope")
    if cover_bottom - display_top < clearance or cover_bottom - PI_MAX_Z < clearance:
        raise ValueError("Nominal vertical clearance is below REQ-003")
    if lip_height <= 0 or window_w > 59.2 or window_h > 29.2:
        raise ValueError("Display retainer concept fails the raw-panel bounding case")
    if edge_r < 0.5 or 2 * edge_r >= cover_t:
        raise ValueError("Cover edge fillet does not meet REQ-011")
    if (spacer_d - clearance_d) / 2 < 1.0:
        raise ValueError("Spacer wall is below 1 mm")
    if alignment < 0 or clearance < 1.0:
        raise ValueError("Invalid alignment or clearance")
    if wall_t < 4.0 or abs(wall_t - 5.0) > 1e-9:
        raise ValueError("This layout requires the documented 5 mm wall stack")

    b = Builder(design)
    green, black, silver, amber = "#147d73", "#20252b", "#c0c5cc", "#d8b78a"
    petg, panel, white, brass = "#4f86c6", "#d7d9dc", "#f2f0e9", "#b08d57"

    # Desk and controlled Pi reference envelopes.
    b.box("P-000_desk", [-20, -20, -1], [125, 95, 1], "#3b424d")
    b.rounded("P-001_pi_board", (42.5, 28), (85, 56), 3.0, PI_Z, 1.6, green)
    for index, (x, y) in enumerate(PI_HOLES):
        b.cylinder(f"cut_pi_hole_{index}", [x, y, PI_Z - 0.5], 2.6, 2.7, black, operation="cut", targets=["P-001_pi_board"])
    reference = json.loads((ROOT / "evidence/supplier/pi4-digitized-envelopes.json").read_text())
    for body in reference["bodies"]:
        x0, y0, x1, y1 = body["mm_bbox"]
        color = black if body["id"] == "P-001_gpio_header" else ("#4f86c6" if body["id"] == "P-001_wireless_keepout" else silver)
        opacity = 1.0 if body["id"] == "P-001_gpio_header" else 0.35
        b.box(body["id"], [x0, y0, pi_top], [x1 - x0, y1 - y0, PI_Z + body["z_top_drawing"] - pi_top], color, opacity=opacity)

    # Waveshare HAT+ reference. Local (x, y) maps to Pi (x, 56 - y).
    b.rounded("P-002_hat_board", (32.5, 40.75), (65, 30.5), 3.5, hat_bottom, 1.6, black)
    hat_holes = [(3.5, 52.5), (61.5, 52.5), (61.5, 29.5)]
    for index, (x, y) in enumerate(hat_holes):
        b.cylinder(f"cut_hat_hole_{index}", [x, y, hat_bottom - 0.5], 2.6, 2.75, black, operation="cut", targets=["P-002_hat_board"])
    socket_z = PI_Z + 6.0
    b.box("P-002_gpio_socket_keepout", [7.1, 49.96, socket_z], [50.8, 5.08, hat_bottom - socket_z], silver, opacity=0.35)
    b.box("P-002_component_keepout", [8, 30, hat_top], [48, 20, display_bottom - 2.0 - hat_top], silver, opacity=0.35)
    b.box("P-002_battery_header_keepout", [53, 39, hat_top], [5, 4, 2.0], white)
    b.box("P-002_fpc_connector_keepout", [0.5, 36, hat_top], [4.5, 8, 1.4], white)

    # Raw panel, active area and continuous smooth-FPC visual envelope.
    b.rounded("P-003_display_panel", (32.5, 40.75), (59.2, 29.2), 2.0, display_bottom, 1.0, panel)
    b.box("P-003_active_area", [8.225, 28.8977, display_top], [48.55, 23.7046, 0.1], white)
    fpc_cx = 0.75 + fpc_r
    fpc_cz = display_bottom - 0.2 - fpc_r
    if fpc_r <= 0.3 or fpc_cz <= hat_top:
        raise ValueError("FPC bend radius does not fit the assumed stack")
    sections: list[dict[str, str]] = []
    def add_fpc_section(name: str, origin: list[float], y_dir: list[float]) -> None:
        b.design.call("sketch.create", plane={"origin": origin, "x_dir": [0, 1, 0], "y_dir": y_dir}, name=name)
        b.design.call("sketch.rectangle.rounded", p0=[-4, -0.15], p1=[4, 0.15], radius=0.1, connect=False, sketch=name)
        b.design.call("sketch.finish")
        sections.append({"sketch": name})
    add_fpc_section("sk_fpc_straight_bottom", [0.75, 40, hat_top], [-1, 0, 0])
    for index in range(9):
        angle = math.pi - index * (math.pi / 2) / 8
        cos_a, sin_a = math.cos(angle), math.sin(angle)
        add_fpc_section(f"sk_fpc_bend_{index}", [fpc_cx + fpc_r * cos_a, 40, fpc_cz + fpc_r * sin_a], [cos_a, 0, sin_a])
    add_fpc_section("sk_fpc_straight_top", [3.6, 40, display_bottom - 0.2], [0, 0, 1])
    b.loft("P-003_fpc_envelope", sections, amber)

    # One-piece floor and wall ring. Finish each before joining them.
    b.rounded("P-200_enclosure_base", (42.5, 28), (100, 70), 5.0, 0.0, 2.5, petg)
    for index, (x, y) in enumerate(PI_HOLES):
        hole_d = 4.0 if index < 2 else clearance_d
        b.cylinder(f"cut_base_hole_{index}", [x, y, -0.5], 3.5, hole_d, black, operation="cut", targets=["P-200_enclosure_base"])
    b.fillet("P-200_enclosure_base", [[80, 60, 2.5]], edge_r)
    b.fillet("P-200_enclosure_base", [[80, -5, 0.0]], edge_r)

    ring_bottom = 2.45
    b.rounded("P-210_wall_ring", (42.5, 28), (100, 70), 5.0, ring_bottom, cover_bottom - ring_bottom, petg, paint=False)
    b.rounded("cut_wall_cavity", (42.5, 28), (90, 60), 3.0, 2.0, cover_bottom - 1.0, black, operation="cut", targets=["P-210_wall_ring"])
    b.fillet("P-210_wall_ring", [[80, 60, cover_bottom]], edge_r)
    b.fillet("P-210_wall_ring", [[80, -5, ring_bottom]], edge_r)

    front_plane = {"origin": [0, -1, 0], "x_dir": [1, 0, 0], "y_dir": [0, 0, 1]}
    back_plane = {"origin": [0, 64, 0], "x_dir": [1, 0, 0], "y_dir": [0, 0, 1]}
    right_plane = {"origin": [86, 0, 0], "x_dir": [0, 1, 0], "y_dir": [0, 0, 1]}
    left_plane = {"origin": [-8, 0, 0], "x_dir": [0, 1, 0], "y_dir": [0, 0, 1]}
    wall_openings = [
        ("front connector opening", front_plane, (29, 11.5), (54, 15), 1.0, 8.0),
        ("front vent A", front_plane, (70, 8), (16, 3), 1.2, 8.0),
        ("front vent B", front_plane, (70, 15), (16, 3), 1.2, 8.0),
        ("right connector opening", right_plane, (23, 11.5), (48, 15), 2.0, 8.0),
        ("back vent A", back_plane, (25, 11.5), (30, 8), 1.5, 8.0),
        ("back vent B", back_plane, (65, 11.5), (30, 8), 1.5, 8.0),
        ("left vent A", left_plane, (15, 11.5), (20, 8), 1.5, 7.0),
        ("left vent B", left_plane, (42, 11.5), (20, 8), 1.5, 7.0),
    ]
    for name, plane, center, size, radius, distance in wall_openings:
        b.rounded("cut_" + name.replace(" ", "_"), center, size, radius, 0.0, distance, black, operation="cut", targets=["P-210_wall_ring"], plane=plane)
    face_specs = [
        (front_plane, "xz", -7.0, -2.0),
        (back_plane, "xz", 63.0, 58.0),
        (right_plane, "yz", 92.5, 87.5),
        (left_plane, "yz", -7.5, -2.5),
    ]
    for name, plane, center, size, radius, distance in wall_openings:
        for candidate_plane, orientation, outer, inner in face_specs:
            if plane is not candidate_plane:
                continue
            for face in (outer, inner):
                if orientation == "xz":
                    cx, cz = center
                    width, height = size
                    points = [[cx, face, cz - height / 2], [cx, face, cz + height / 2], [cx - width / 2, face, cz], [cx + width / 2, face, cz]]
                else:
                    cy, cz = center
                    width, height = size
                    points = [[face, cy, cz - height / 2], [face, cy, cz + height / 2], [face, cy - width / 2, cz], [face, cy + width / 2, cz]]
                b.design.call("solid.fillet", edges=points, radius=edge_r, body="P-210_wall_ring", tangent_chain=False)
    for index, (x, y) in enumerate(WALL_BOLTS):
        b.cylinder(f"cut_wall_insert_{index}", [x, y, 17.0], 4.0, 4.0, black, operation="cut", targets=["P-210_wall_ring"])
    design.call("solid.combine", target="P-200_enclosure_base", tools=["P-210_wall_ring"], operation="join")

    # Representative annular inserts; exact thread and press-fit selection is open.
    for index, (x, y) in enumerate(PI_HOLES[:2], start=1):
        name = f"P-250_insert_pi_{index}"
        b.cylinder(name, [x, y, 0.0], 2.5, 4.0, brass)
        b.cylinder("cut_" + name, [x, y, -0.5], 3.5, 2.0, black, operation="cut", targets=[name])
    for index, (x, y) in enumerate(WALL_BOLTS, start=1):
        name = f"P-250_insert_wall_{index}"
        b.cylinder(name, [x, y, 17.5], 3.0, 4.0, brass)
        b.cylinder("cut_" + name, [x, y, 17.0], 4.0, 2.0, black, operation="cut", targets=[name])

    # Bottom full spacers and top printed locators. No top bolt crosses the panel.
    for index, (x, y) in enumerate(PI_HOLES[:2], start=1):
        name = f"P-120_spacer_{index}"
        b.cylinder(name, [x, y, pi_top], cover_bottom - pi_top, spacer_d, "#d9a441")
        b.cylinder("cut_" + name, [x, y, pi_top - 0.5], cover_bottom - pi_top + 1.0, clearance_d, black, operation="cut", targets=[name])
    for index, (x, y) in enumerate(PI_HOLES[2:], start=3):
        lower = f"P-120_spacer_{index}"
        upper = f"P-120_spacer_{index + 2}"
        b.cylinder(lower, [x, y, pi_top], hat_bottom - pi_top, spacer_d, "#d9a441")
        b.cylinder(lower, [x, y, PI_Z], pi_top - PI_Z + 0.05, 2.5, "#d9a441", operation="join", targets=[lower])
        b.cylinder(lower, [x, y, hat_bottom - 0.05], hat_top - hat_bottom + 0.05, 2.5, "#d9a441", operation="join", targets=[lower])
        b.cylinder(upper, [x, y, hat_top], 15.0 - hat_top, spacer_d, "#d9a441")

    # Four cover-removal bolts: two bottom Pi bolts and two outer-wall bolts.
    bolt_specs = [
        ("P-130_bolt_1", PI_HOLES[0], 0.0),
        ("P-130_bolt_2", PI_HOLES[1], 0.0),
        ("P-130_bolt_3", WALL_BOLTS[0], 17.5),
        ("P-130_bolt_4", WALL_BOLTS[1], 17.5),
    ]
    for name, (x, y), z0 in bolt_specs:
        b.cylinder(name, [x, y, z0], cover_top + 0.6 - z0, 2.5, silver)
        b.cylinder(name, [x, y, cover_top], 0.6, 6.0, silver, operation="join", targets=[name])
        b.cylinder(name, [x, y, cover_top + 0.5], 2.1, 4.5, silver, operation="join", targets=[name])

    # Removable top cover and integrated display retainer.
    cover_center = (42.5, 28.0)
    outer_x0, outer_x1 = cover_center[0] - cover_w / 2, cover_center[0] + cover_w / 2
    outer_y0, outer_y1 = cover_center[1] - cover_d / 2, cover_center[1] + cover_d / 2
    b.rounded("P-100_cover", cover_center, (cover_w, cover_d), cover_r, cover_bottom, cover_t, petg, opacity=0.88)
    top_openings = [
        ((30, 14), (40, 12), 3.0),
        ((75, 14), (20, 12), 3.0),
        ((79, 39), (18, 22), 3.0),
        ((32.5, 59), (45, 4), 1.5),
        ((30, -2), (40, 4), 1.5),
    ]
    for index, (center, size, radius) in enumerate(top_openings):
        b.rounded(f"cut_cover_opening_{index}", center, size, radius, cover_bottom - 0.5, cover_t + 1.0, black, operation="cut", targets=["P-100_cover"])
    b.rounded("cut_display_window_cover", (32.5, 40.75), (window_w, window_h), 2.0, cover_bottom - 0.5, cover_t + 1.0, black, operation="cut", targets=["P-100_cover"])
    for index, (x, y) in enumerate(COVER_BOLTS):
        if x < outer_x0 + 3 - 1e-6 or x > outer_x1 - 3 + 1e-6 or y < outer_y0 + 3 - 1e-6 or y > outer_y1 - 3 + 1e-6:
            raise ValueError("Cover bolt lacks washer edge margin")
        if index < 2:
            b.cylinder(f"cut_cover_hole_{index}", [x, y, cover_bottom - 0.5], cover_t + 1.0, clearance_d, black, operation="cut", targets=["P-100_cover"])
    b.fillet("P-100_cover", [[70, 60, cover_top]], edge_r)
    b.fillet("P-100_cover", [[80, -5, cover_bottom]], edge_r)

    b.rounded("P-110_retainer", (32.5, 40.75), (65, 34), 3.5, lip_bottom, lip_height, petg, paint=False)
    b.rounded("cut_display_window_retainer", (32.5, 40.75), (window_w, window_h), 2.0, lip_bottom - 0.5, lip_height + 1.0, black, operation="cut", targets=["P-110_retainer"])
    b.fillet("P-110_retainer", [[2.0, 30.0, cover_bottom]], edge_r)
    b.fillet("P-110_retainer", [[2.0, 30.0, lip_bottom]], edge_r)
    design.call("solid.combine", target="P-100_cover", tools=["P-110_retainer"], operation="join")
    for index, (x, y) in enumerate(COVER_BOLTS):
        if index >= 2:
            b.cylinder(f"cut_cover_hole_{index}", [x, y, cover_bottom - 0.5], cover_t + 1.0, 4.2, black, operation="cut", targets=["P-100_cover"])

    ventilation_area = sum(_rounded_area(size[0], size[1], radius) for _, _, _, size, radius, _ in wall_openings)
    ventilation_area += sum(_rounded_area(size[0], size[1], radius) for _, size, radius in top_openings)
    if ventilation_area < ventilation_target:
        raise ValueError(f"Ventilation area {ventilation_area:.1f} mm^2 is below target {ventilation_target:.1f} mm^2")

    b.finish()
    print(json.dumps({
        "revision": "A",
        "status": "offline DRAFT full enclosure with calibrated Pi envelopes; not fit-validated or released",
        "pi_digitization_max_hole_error_mm": reference["max_mounting_hole_error_mm"],
        "pi_reference_body_count": len(reference["bodies"]),
        "enclosure_plan_mm": [cover_w, cover_d],
        "base_and_wall_top_z_mm": cover_bottom,
        "cover_z_mm": [cover_bottom, cover_top],
        "cover_top_limit_mm": PI_MAX_Z + 30,
        "display_window_mm": [window_w, window_h],
        "nominal_display_clearance_mm": cover_bottom - display_top,
        "nominal_pi_connector_clearance_mm": cover_bottom - PI_MAX_Z,
        "ventilation_area_mm2": ventilation_area,
        "ventilation_target_mm2": ventilation_target,
        "ventilation_margin_mm2": ventilation_area - ventilation_target,
        "cover_fastener_count": len(COVER_BOLTS),
        "top_locator_top_z_mm": 15.0,
        "display_bottom_z_mm": display_bottom,
        "open_exceptions": ["IF-002 pin orientation", "IF-003 FPC and stack height", "IF-004 HAT mounting", "IF-007 RF keepout", "IF-009 alignment tolerance", "FPC bend radius is a visual assumption", "insert thread and press-fit ratings", "digitized envelope uncertainty and unlabeled heights", "material allowables", "thermal and physical tests"],
    }, indent=2))
