"""Revision A offline DRAFT Raspberry Pi 4 e-ink cover, millimetres.

Pi XY datum is the supplier top-view lower-left; X points to USB/Ethernet,
Y points to the GPIO header and Z is up. The desk top is Z = 0 and the Pi
PCB bottom is Z = 2.5. Reference bodies are envelopes, not vendor CAD.
HAT+ mounting, assembled height, FPC bend and RF keepout remain unverified.
"""
from __future__ import annotations

import json
import math
from typing import Any, Protocol

from pint import Quantity


class Design(Protocol):
    def call(self, command: str, **params: Any) -> dict[str, Any]: ...


PaintGroups = dict[tuple[str, float], list[str]]
PI_Z = 2.5
PI_MAX_Z = PI_Z + 16.0
HOLES = [(3.5, 3.5), (61.5, 3.5), (3.5, 52.5), (61.5, 52.5)]


def _mm(parameters: dict[str, Quantity], key: str, fallback: float) -> float:
    value = parameters.get(key)
    return float(value.to("mm").magnitude) if value is not None else fallback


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

    def rounded(self, name: str, center: tuple[float, float], size: tuple[float, float], radius: float, z: float, distance: float, color: str, *, operation: str = "new", targets: list[str] | None = None, opacity: float = 1.0, paint: bool = True) -> None:
        width, height = size
        if min(width, height, distance) <= 0 or not 0 < radius <= min(width, height) / 2:
            raise ValueError(f"Invalid rounded profile for {name}")
        self.sketch_count += 1
        sketch = f"sk_{self.sketch_count:03d}_{name}"
        self.design.call("sketch.create", plane={"origin": [0, 0, z], "x_dir": [1, 0, 0], "y_dir": [0, 1, 0]}, name=sketch)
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
    spacer_d = _mm(parameters, "spacer_outer_diameter", 6.0)
    clearance_d = _mm(parameters, "fastener_clearance_diameter", 2.85)
    fpc_r = _mm(parameters, "fpc_bend_radius", 2.0)

    pi_top = PI_Z + 1.6
    hat_top = hat_bottom + 1.6
    display_top = display_bottom + 1.0
    cover_top = cover_bottom + cover_t
    lip_bottom = display_top
    lip_height = cover_bottom - lip_bottom
    window_w = 48.55 + 2 * (clearance + alignment)
    window_h = 23.7046 + 2 * (clearance + alignment)
    nut_bottom = PI_Z - 2.0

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
    if alignment < 0 or clearance < 1.0 or nut_bottom < 0.5:
        raise ValueError("Invalid alignment, clearance or fastener tip stack")

    b = Builder(design)
    green, black, silver, amber = "#147d73", "#20252b", "#c0c5cc", "#d8b78a"
    petg, panel, white = "#4f86c6", "#d7d9dc", "#f2f0e9"

    # Desk and controlled Pi reference envelopes.
    b.box("P-000_desk", [-20, -20, -1], [125, 95, 1], "#3b424d")
    b.rounded("P-001_pi_board", (42.5, 28), (85, 56), 3.0, PI_Z, 1.6, green)
    for index, (x, y) in enumerate(HOLES):
        b.cylinder(f"cut_pi_hole_{index}", [x, y, PI_Z - 0.5], 2.6, 2.7, black, operation="cut", targets=["P-001_pi_board"])
    b.box("P-001_gpio_header", [7.1, 49.96, pi_top], [50.8, 5.08, 8.5 - 1.6], black)
    b.box("P-001_right_connector_keepout", [65, 0, pi_top], [20, 45.75, 16.0 - 1.6], silver, opacity=0.35)
    b.box("P-001_bottom_connector_keepout", [7.7, -6, pi_top], [47.3, 12, 16.0 - 1.6], silver, opacity=0.35)
    b.box("P-001_wireless_keepout", [4, 35, pi_top], [16, 13, 2.4], "#4f86c6", opacity=0.35)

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

    # Raw panel, active area and folded-FPC visual envelope.
    b.rounded("P-003_display_panel", (32.5, 40.75), (59.2, 29.2), 2.0, display_bottom, 1.0, panel)
    b.box("P-003_active_area", [8.225, 28.8977, display_top], [48.55, 23.7046, 0.1], white)
    # Smooth visual FPC bend. Radius is an explicit assumption, not vendor data.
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

    # Cover plate, ventilation openings and integrated display retainer.
    cover_center = (42.5, 28.0)
    outer_x0, outer_x1 = cover_center[0] - cover_w / 2, cover_center[0] + cover_w / 2
    outer_y0, outer_y1 = cover_center[1] - cover_d / 2, cover_center[1] + cover_d / 2
    b.rounded("P-100_cover", cover_center, (cover_w, cover_d), cover_r, cover_bottom, cover_t, petg, opacity=0.88)
    openings = [
        ((32.5, 40.75), (window_w, window_h), 2.0),
        ((30, 14), (40, 12), 3.0),
        ((75, 14), (20, 12), 3.0),
        ((79, 39), (18, 22), 3.0),
        ((32.5, 59), (45, 4), 1.5),
        ((30, -2), (40, 4), 1.5),
    ]
    for index, (center, size, radius) in enumerate(openings):
        if center[0] - size[0] / 2 < outer_x0 or center[0] + size[0] / 2 > outer_x1 or center[1] - size[1] / 2 < outer_y0 or center[1] + size[1] / 2 > outer_y1:
            raise ValueError(f"Opening {index} falls outside the cover")
        b.rounded(f"cut_cover_opening_{index}", center, size, radius, cover_bottom - 0.5, cover_t + 1.0, black, operation="cut", targets=["P-100_cover"])
    for index, (x, y) in enumerate(HOLES):
        if not outer_x0 + 4 < x < outer_x1 - 4 or not outer_y0 + 4 < y < outer_y1 - 4:
            raise ValueError("Mounting stack lacks cover edge margin")
        b.cylinder(f"cut_cover_hole_{index}", [x, y, cover_bottom - 0.5], cover_t + 1.0, clearance_d, black, operation="cut", targets=["P-100_cover"])
    b.fillet("P-100_cover", [[outer_x1 - 2.5, outer_y1 - 3, cover_top]], edge_r)
    b.fillet("P-100_cover", [[outer_x1 - 2.5, outer_y0 + 2, cover_bottom]], edge_r)

    # Finish the retainer independently before joining it; no later cuts or blends.
    b.rounded("P-110_retainer", (32.5, 40.75), (65, 35), 3.5, lip_bottom, lip_height, petg, paint=False)
    b.rounded("cut_display_window_retainer", (32.5, 40.75), (window_w, window_h), 2.0, lip_bottom - 0.5, lip_height + 1.0, black, operation="cut", targets=["P-110_retainer"])
    for index, (x, y) in enumerate(HOLES):
        b.cylinder(f"cut_retainer_hole_{index}", [x, y, lip_bottom - 0.5], lip_height + 1.0, clearance_d, black, operation="cut", targets=["P-110_retainer"])
    b.fillet("P-110_retainer", [[2.0, 30.0, cover_bottom]], edge_r)
    b.fillet("P-110_retainer", [[2.0, 30.0, lip_bottom]], edge_r)
    design.call("solid.combine", target="P-100_cover", tools=["P-110_retainer"], operation="join")

    # Printed support stacks and distinct M2.5 through-bolt assemblies.
    spacer_specs = [
        ("P-120_spacer_1", HOLES[0], pi_top, cover_bottom),
        ("P-120_spacer_2", HOLES[1], pi_top, cover_bottom),
        ("P-120_spacer_3", HOLES[2], pi_top, hat_bottom),
        ("P-120_spacer_4", HOLES[3], pi_top, hat_bottom),
        ("P-120_spacer_5", HOLES[2], hat_top, lip_bottom),
        ("P-120_spacer_6", HOLES[3], hat_top, lip_bottom),
    ]
    for name, (x, y), z0, z1 in spacer_specs:
        b.cylinder(name, [x, y, z0], z1 - z0, spacer_d, "#d9a441")
        b.cylinder(f"cut_{name}", [x, y, z0 - 0.5], z1 - z0 + 1.0, clearance_d, black, operation="cut", targets=[name])
    for index, (x, y) in enumerate(HOLES, start=1):
        name = f"P-130_bolt_{index}"
        b.cylinder(name, [x, y, nut_bottom], cover_top + 0.6 - nut_bottom, 2.5, silver)
        b.cylinder(name, [x, y, cover_top], 0.6, 6.0, silver, operation="join", targets=[name])
        b.cylinder(name, [x, y, cover_top + 0.5], 2.1, 4.5, silver, operation="join", targets=[name])
        b.cylinder(name, [x, y, nut_bottom], 1.4, 5.0, silver, operation="join", targets=[name])
        b.cylinder(name, [x, y, PI_Z - 0.6], 0.6, 6.0, silver, operation="join", targets=[name])

    b.finish()
    print(json.dumps({
        "revision": "A",
        "status": "offline DRAFT layout; not fit-validated or released",
        "cover_plan_mm": [cover_w, cover_d],
        "cover_z_mm": [cover_bottom, cover_top],
        "cover_top_limit_mm": PI_MAX_Z + 30,
        "display_window_mm": [window_w, window_h],
        "nominal_display_clearance_mm": cover_bottom - display_top,
        "nominal_pi_connector_clearance_mm": cover_bottom - PI_MAX_Z,
        "spacer_wall_mm": (spacer_d - clearance_d) / 2,
        "fastener_count": len(HOLES),
        "fastener_tip_clearance_mm": nut_bottom,
        "open_exceptions": ["IF-002 pin orientation", "IF-003 FPC and stack height", "IF-004 HAT mounting", "IF-007 RF keepout", "IF-009 alignment tolerance", "FPC bend radius is a visual assumption", "material allowables", "thermal and physical tests"],
    }, indent=2))
