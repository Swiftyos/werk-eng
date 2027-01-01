"""Visual Elegoo Uno PWM LED + Rigol DHO804 instructional assembly.

All dimensions are millimetres, Z is up, and the bench starts at Z = 0.
This is a visual wiring guide, not a manufacturing or electrical simulation model.
"""

from __future__ import annotations

import math
from typing import Any, Protocol

from pint import Quantity


class Design(Protocol):
    def call(self, command: str, **params: Any) -> dict[str, Any]: ...


PaintGroups = dict[tuple[str, float], list[str]]


def _paint(paint: PaintGroups, name: str, color: str, opacity: float = 1.0) -> None:
    paint.setdefault((color, opacity), []).append(name)


def _finish_paint(design: Design, paint: PaintGroups) -> None:
    for (color, opacity), names in paint.items():
        design.call(
            "appearance.assign",
            bodies=names,
            color=color,
            opacity=opacity,
        )


def _box(
    design: Design,
    paint: PaintGroups,
    name: str,
    corner: list[float],
    size: list[float],
    color: str,
    *,
    operation: str = "new",
    targets: list[str] | None = None,
    opacity: float = 1.0,
) -> None:
    kwargs: dict[str, Any] = {
        "corner": corner,
        "length": size[0],
        "width": size[1],
        "height": size[2],
        "operation": operation,
    }
    if operation == "new":
        kwargs["body_name"] = name
    if targets is not None:
        kwargs["targets"] = targets
    design.call("solid.box", **kwargs)
    if operation == "new":
        _paint(paint, name, color, opacity)


def _cylinder(
    design: Design,
    paint: PaintGroups,
    name: str,
    base: list[float],
    axis: list[float] | str,
    height: float,
    diameter: float,
    color: str,
    *,
    operation: str = "new",
    targets: list[str] | None = None,
    top_diameter: float | None = None,
    opacity: float = 1.0,
) -> None:
    command = "solid.cone" if top_diameter is not None else "solid.cylinder"
    kwargs: dict[str, Any] = {
        "base": base,
        "axis": axis,
        "height": height,
        "diameter": diameter,
        "operation": operation,
    }
    if top_diameter is not None:
        kwargs["top_diameter"] = top_diameter
    if operation == "new":
        kwargs["body_name"] = name
    if targets is not None:
        kwargs["targets"] = targets
    design.call(command, **kwargs)
    if operation == "new":
        _paint(paint, name, color, opacity)


def _sphere(
    design: Design,
    paint: PaintGroups,
    name: str,
    center: list[float],
    diameter: float,
    color: str,
    *,
    operation: str = "new",
    targets: list[str] | None = None,
    opacity: float = 1.0,
) -> None:
    kwargs: dict[str, Any] = {
        "center": center,
        "diameter": diameter,
        "operation": operation,
    }
    if operation == "new":
        kwargs["body_name"] = name
    if targets is not None:
        kwargs["targets"] = targets
    design.call("solid.sphere", **kwargs)
    if operation == "new":
        _paint(paint, name, color, opacity)


def _unit(vector: list[float]) -> list[float]:
    length = math.sqrt(sum(component * component for component in vector))
    if length <= 1e-9:
        raise ValueError("A wire segment needs two distinct points")
    return [component / length for component in vector]


def _offset(point: list[float], direction: list[float], distance: float) -> list[float]:
    return [point[i] + direction[i] * distance for i in range(3)]


def _wire(
    design: Design,
    paint: PaintGroups,
    name: str,
    points: list[list[float]],
    radius: float,
    color: str,
    *,
    opacity: float = 1.0,
) -> None:
    """Make one named body from overlapping cylindrical segments."""
    first = True
    for start, end in zip(points, points[1:]):
        delta = [end[i] - start[i] for i in range(3)]
        length = math.sqrt(sum(component * component for component in delta))
        if length <= 1e-9:
            continue
        direction = _unit(delta)
        extension = min(0.35, length * 0.15)
        segment_start = _offset(start, direction, -extension)
        _cylinder(
            design,
            paint,
            name,
            segment_start,
            direction,
            length + 2.0 * extension,
            radius * 2.0,
            color,
            operation="new" if first else "join",
            targets=None if first else [name],
            opacity=opacity,
        )
        first = False
    if first:
        raise ValueError(f"Wire {name!r} has no non-zero segments")


def _sketch_body(
    design: Design,
    paint: PaintGroups,
    name: str,
    sketch_name: str,
    z: float,
    draw: Any,
    color: str,
    distance: float,
) -> None:
    """Extrude disjoint sketch profiles as one named, coloured body."""
    design.call(
        "sketch.create",
        plane={"origin": [0.0, 0.0, z], "x_dir": [1, 0, 0], "y_dir": [0, 1, 0]},
        name=sketch_name,
    )
    draw(sketch_name)
    design.call("sketch.finish")
    design.call(
        "solid.extrude",
        sketch=sketch_name,
        distance=distance,
        operation="new",
        body_name=name,
        touching="one_body",
    )
    # Some SolidCraft versions include pre-existing bodies in the reply.
    # touching="one_body" creates only this named body, so repaint nothing else.
    _paint(paint, name, color)


def _text_body(
    design: Design,
    paint: PaintGroups,
    name: str,
    sketch_name: str,
    z: float,
    labels: list[tuple[str, float, float]],
    height: float,
    color: str,
) -> None:
    def draw(sketch: str) -> None:
        for text, x, y in labels:
            design.call(
                "sketch.text",
                text=text,
                at=[x, y],
                height=height,
                align="center",
                vertical_align="middle",
                sketch=sketch,
            )

    _sketch_body(design, paint, name, sketch_name, z, draw, color, 0.18)


def _tie_point_body(
    design: Design,
    paint: PaintGroups,
    name: str,
    sketch_name: str,
    z: float,
    points: list[tuple[float, float]],
    color: str,
) -> None:
    def draw(sketch: str) -> None:
        for x, y in points:
            design.call(
                "sketch.circle.center",
                center=[x, y],
                diameter=0.72,
                connect=False,
                sketch=sketch,
            )

    _sketch_body(design, paint, name, sketch_name, z, draw, color, 0.12)


def _mm(parameters: dict[str, Quantity], key: str, fallback: float) -> float:
    value = parameters.get(key)
    return float(value.to("mm").magnitude) if value is not None else fallback


def build(parameters: dict[str, Quantity], design: Design) -> None:
    """Build the complete visual wiring guide as separately named bodies."""
    arduino_w = _mm(parameters, "arduino_width", 68.6)
    arduino_d = _mm(parameters, "arduino_depth", 53.4)
    bread_w = _mm(parameters, "breadboard_width", 120.0)
    bread_d = _mm(parameters, "breadboard_depth", 65.0)
    if min(arduino_w, arduino_d, bread_w, bread_d) <= 0:
        raise ValueError("Board dimensions must be positive")

    paint: PaintGroups = {}
    silver = "#c0c5cc"
    red = "#e63946"
    black = "#20252b"
    green = "#35d07f"

    # Bench and the two main circuit boards.
    _box(design, paint, "00_table", [-190.0, -120.0, 0.0], [440.0, 240.0, 4.0], "#3b424d")

    ax, ay, az = -160.0, -55.0, 4.0
    _box(design, paint, "01_arduino_uno", [ax, ay, az], [arduino_w, arduino_d, 1.6], "#147d73")
    _box(design, paint, "01_arduino_usb_connector", [ax - 8.0, ay + 13.0, 5.6], [12.0, 20.0, 6.0], silver)
    _box(design, paint, "01_arduino_power_jack", [ax + 5.0, ay + arduino_d - 2.0, 5.6], [14.0, 12.0, 8.0], black)
    _box(design, paint, "01_arduino_header_front", [ax + 5.0, ay + 1.5, 5.6], [arduino_w - 10.0, 5.0, 5.0], black)
    _box(design, paint, "01_arduino_header_back", [ax + 5.0, ay + arduino_d - 6.5, 5.6], [arduino_w - 10.0, 5.0, 5.0], black)
    _box(design, paint, "01_arduino_main_chip", [ax + 20.0, ay + 18.0, 5.6], [24.0, 18.0, 2.0], black)

    header_y = ay + 5.0
    pin9_x = ax + arduino_w * 0.63
    gnd_x = ax + arduino_w * 0.18
    _cylinder(design, paint, "03_pin9_header_marker", [pin9_x, header_y, 10.6], "Z", 2.5, 3.2, "#ffcc00")
    _cylinder(design, paint, "07_gnd_header_marker", [gnd_x, header_y, 10.6], "Z", 2.5, 3.2, black)

    bx, by, bz = -60.0, -55.0, 4.0
    bread_top = bz + 10.0
    pitch = 2.54
    group_gap = 1.27
    column_x = [
        bx + 20.0 + index * pitch + (index // 5) * group_gap
        for index in range(30)
    ]
    row_y = [
        by + 17.0 + index * pitch + (pitch if index >= 5 else 0.0)
        for index in range(10)
    ]
    front_minus_y = by + 5.0
    front_plus_y = by + 9.0
    back_plus_y = by + bread_d - 9.0
    back_minus_y = by + bread_d - 5.0
    rail_ys = [front_minus_y, front_plus_y, back_plus_y, back_minus_y]

    def point(column: int, row: str, z: float) -> list[float]:
        return [column_x[column - 1], row_y[ord(row) - ord("a")], z]

    _box(design, paint, "02_breadboard", [bx, by, bz], [bread_w, bread_d, 10.0], "#f2f0e9")
    channel_y = (row_y[4] + row_y[5]) / 2.0
    _box(design, paint, "02_breadboard_center_channel", [bx + 4.0, channel_y - 2.0, bread_top + 0.08], [bread_w - 8.0, 4.0, 0.45], "#b8b5ad")

    # Photo layout: outer negative rails and inner positive rails on both long edges.
    rail_specs = [
        ("front_minus", front_minus_y, "#354a9b", "-"),
        ("front_plus", front_plus_y, red, "+"),
        ("back_plus", back_plus_y, red, "+"),
        ("back_minus", back_minus_y, "#354a9b", "-"),
    ]
    for rail_name, rail_y, rail_color, _symbol in rail_specs:
        _box(
            design,
            paint,
            f"02_breadboard_{rail_name}_rail",
            [bx + 6.0, rail_y - 0.45, bread_top + 0.05],
            [bread_w - 12.0, 0.9, 0.35],
            rail_color,
        )

    number_labels = [
        (str(index + 1), x, y)
        for index, x in enumerate(column_x)
        for y in (by + 12.0, by + bread_d - 12.0)
    ]
    _text_body(design, paint, "02_breadboard_number_markings", "sk_bread_numbers", bread_top + 0.30, number_labels, 1.55, "#4a4a46")
    letter_labels = [
        (chr(ord("a") + index), x, y)
        for index, y in enumerate(row_y)
        for x in (bx + 5.0, bx + bread_w - 5.0)
    ]
    _text_body(design, paint, "02_breadboard_letter_markings", "sk_bread_letters", bread_top + 0.30, letter_labels, 1.8, "#4a4a46")
    plus_labels = [
        (symbol, x, rail_y)
        for _name, rail_y, _color, symbol in rail_specs
        if symbol == "+"
        for x in (bx + 3.0, bx + bread_w - 3.0)
    ]
    minus_labels = [
        (symbol, x, rail_y)
        for _name, rail_y, _color, symbol in rail_specs
        if symbol == "-"
        for x in (bx + 3.0, bx + bread_w - 3.0)
    ]
    _text_body(design, paint, "02_breadboard_plus_markings", "sk_bread_plus", bread_top + 0.30, plus_labels, 2.3, red)
    _text_body(design, paint, "02_breadboard_minus_markings", "sk_bread_minus", bread_top + 0.30, minus_labels, 2.3, "#354a9b")

    # 300 terminal-strip points plus 120 power-rail points: 420 total, grouped like the photo.
    tie_points = [(x, y) for x in column_x for y in row_y]
    tie_points.extend((x, y) for x in column_x for y in rail_ys)
    _tie_point_body(design, paint, "02_breadboard_tie_point_markers", "sk_bread_tie_points", bread_top + 0.12, tie_points, "#8d8982")

    # 230 ohm, 1% five-band resistor: red, orange, black, black, separated brown tolerance.
    signal_y = row_y[2]
    resistor_z = 20.0
    resistor_left = point(8, "c", resistor_z)
    resistor_right = point(14, "c", resistor_z)
    resistor_body_start = point(9, "c", resistor_z)
    resistor_body_end = point(13, "c", resistor_z)
    resistor_length = resistor_body_end[0] - resistor_body_start[0]
    _cylinder(design, paint, "04_resistor_230ohm", resistor_body_start, "X", resistor_length, 4.0, "#d8b78a")
    _wire(design, paint, "04_resistor_leads", [resistor_left, resistor_body_start], 0.55, silver)
    _wire(design, paint, "04_resistor_right_lead", [resistor_body_end, resistor_right], 0.55, silver)
    for suffix, x, color in (
        ("1_red", resistor_body_start[0] + 1.0, red),
        ("2_orange", resistor_body_start[0] + 2.6, "#f28c28"),
        ("3_black", resistor_body_start[0] + 4.2, "#111418"),
        ("4_black", resistor_body_start[0] + 5.8, "#111418"),
        ("5_brown_tolerance", resistor_body_end[0] - 1.0, "#7b4b2a"),
    ):
        _cylinder(design, paint, f"04_resistor_band_{suffix}", [x, signal_y, resistor_z], "X", 0.85, 4.7, color)

    # LED with explicitly named long anode and short cathode legs.
    anode = point(22, "c", bread_top)
    cathode = point(23, "c", bread_top)
    anode_x = anode[0]
    cathode_x = cathode[0]
    led_x = (anode_x + cathode_x) / 2.0
    _cylinder(design, paint, "05_led_anode_long_leg", anode, "Z", 16.0, 1.2, silver)
    _cylinder(design, paint, "06_led_cathode_short_leg", cathode, "Z", 13.0, 1.2, silver)
    _cylinder(design, paint, "05_led_red_dome", [led_x, signal_y, 27.0], "Z", 5.0, 5.0, red, opacity=0.88)
    _sphere(design, paint, "05_led_red_dome", [led_x, signal_y, 32.0], 5.0, red, operation="join", targets=["05_led_red_dome"], opacity=0.88)

    # Arduino pin 9 -> 8c -> resistor 8c..14c -> 22c LED anode; 23c cathode -> GND.
    pin9 = [pin9_x, header_y, 13.0]
    _wire(
        design,
        paint,
        "03_pin9_red_jumper",
        [pin9, [pin9_x, signal_y - 8.0, 17.0], [resistor_left[0], signal_y - 8.0, resistor_z], resistor_left],
        1.15,
        red,
    )
    _wire(
        design,
        paint,
        "05_led_anode_jumper",
        [resistor_right, [anode_x, signal_y, resistor_z], [anode_x, signal_y, 30.0]],
        1.0,
        "#f4a261",
    )
    ground_node = [column_x[5], front_minus_y, 16.0]
    _wire(
        design,
        paint,
        "07_ground_black_jumper",
        [
            [cathode_x, signal_y, 24.0],
            [cathode_x, front_minus_y, 18.0],
            [ground_node[0], front_minus_y, 18.0],
            ground_node,
        ],
        1.15,
        black,
    )
    _wire(
        design,
        paint,
        "07_ground_rail_link",
        [[gnd_x, header_y, 13.0], [gnd_x, front_minus_y, 16.0], ground_node],
        1.15,
        black,
    )

    # Simplified reference envelope of the black Elegoo power module in the photo.
    # It is intentionally not wired: the photo does not establish the exact pinout.
    mx, my, mz = -55.0, 20.0, 4.0
    module_black = "#111418"
    module_white = "#f2f0e9"
    _box(design, paint, "11_elegoo_power_module", [mx, my, mz], [65.0, 50.0, 1.6], module_black)
    for index, (x, y) in enumerate(((mx + 5, my + 5), (mx + 60, my + 5), (mx + 5, my + 45), (mx + 60, my + 45))):
        _cylinder(design, paint, f"11_power_module_mount_ring_{index}", [x, y, 5.6], "Z", 0.6, 5.0, silver)
        _cylinder(design, paint, f"11_power_module_mount_hole_{index}", [x, y, 5.75], "Z", 0.8, 2.4, module_black)

    # USB input, barrel jack, power switch, and green indicator.
    _box(design, paint, "11_power_module_usb", [mx + 3, my - 6, 5.6], [18.0, 12.0, 8.0], silver)
    _box(design, paint, "11_power_module_usb_opening", [mx + 6, my - 7, 7.0], [12.0, 1.0, 5.0], module_black)
    _cylinder(design, paint, "11_power_module_barrel_jack", [mx + 53, my + 2, 10.0], [0.0, -1.0, 0.0], 12.0, 12.0, module_black)
    _cylinder(design, paint, "11_power_module_barrel_pin", [mx + 53, my - 10, 10.0], [0.0, -1.0, 0.0], 2.0, 3.0, silver)
    _box(design, paint, "11_power_module_switch_base", [mx + 29, my - 4, 5.6], [12.0, 10.0, 2.0], silver)
    _box(design, paint, "11_power_module_switch", [mx + 32, my - 5, 7.6], [6.0, 5.0, 4.0], module_black)
    _cylinder(design, paint, "11_power_module_indicator", [mx + 27, my + 10, 5.6], "Z", 2.0, 5.0, green)
    _sphere(design, paint, "11_power_module_indicator", [mx + 27, my + 10, 8.0], 5.0, green, operation="join", targets=["11_power_module_indicator"])

    # Regulators and white output headers with metal pins.
    for index, x in enumerate((mx + 18, mx + 36)):
        _box(design, paint, f"11_power_module_regulator_{index}", [x, my + 18, 5.6], [12.0, 14.0, 5.0], module_black)
        _box(design, paint, f"11_power_module_regulator_tab_{index}", [x + 2, my + 20, 10.6], [8.0, 6.0, 1.0], silver)
    for name, x, width in (("left", mx + 3, 18.0), ("center", mx + 25, 15.0), ("right", mx + 45, 17.0)):
        _box(design, paint, f"11_power_module_header_{name}", [x, my + 36, 5.6], [width, 8.0, 4.0], module_white)
        for pin in range(4):
            px = x + 2.0 + pin * (width - 4.0) / 3.0
            _cylinder(design, paint, f"11_power_module_header_{name}_pin_{pin}", [px, my + 40, 9.6], "Z", 4.0, 1.4, silver)

    module_labels = [
        ("ELEGOO", mx + 10, my + 14),
        ("USB", mx + 12, my + 10),
        ("DC-IN", mx + 53, my + 10),
        ("OFF", mx + 35, my + 10),
        ("3.3V", mx + 12, my + 33),
        ("5V", mx + 53, my + 33),
        ("GND", mx + 32.5, my + 33),
    ]
    _text_body(design, paint, "11_power_module_labels", "sk_power_module_labels", 5.85, module_labels, 1.8, module_white)
    # Simplified DHO804 with a visible PWM trace on its front screen.
    _box(design, paint, "10_scope_dho804", [75.0, 15.0, 4.0], [150.0, 80.0, 90.0], "#d7d9dc")
    _box(design, paint, "10_scope_screen", [88.0, 14.0, 38.0], [100.0, 1.0, 48.0], "#102a43")
    _box(design, paint, "10_scope_brand_plate", [94.0, 13.4, 82.0], [54.0, 0.8, 4.0], "#4a5560")
    _wire(
        design,
        paint,
        "10_scope_screen_pwm_trace",
        [
            [95.0, 13.2, 58.0],
            [110.0, 13.2, 58.0],
            [110.0, 13.2, 72.0],
            [125.0, 13.2, 72.0],
            [125.0, 13.2, 58.0],
            [140.0, 13.2, 58.0],
            [140.0, 13.2, 72.0],
            [155.0, 13.2, 72.0],
            [155.0, 13.2, 58.0],
            [175.0, 13.2, 58.0],
        ],
        0.75,
        green,
    )
    for index, z in enumerate((25.0, 50.0, 75.0)):
        _cylinder(design, paint, f"10_scope_control_knob_{index}", [205.0, 15.0, z], [0.0, -1.0, 0.0], 6.0, 12.0, "#4a5560")

    # Red probe on the pin-9 side of the resistor, black clip on GND.
    probe_tip = [resistor_left[0], signal_y, 22.0]
    probe_direction = _unit([-0.25, -0.45, 1.0])
    probe_neck = _offset(probe_tip, probe_direction, 10.0)
    probe_end = _offset(probe_tip, probe_direction, 42.0)
    _cylinder(
        design,
        paint,
        "08_scope_red_probe_tip",
        probe_tip,
        probe_direction,
        10.0,
        1.4,
        silver,
        top_diameter=5.0,
    )
    _wire(design, paint, "08_scope_red_probe_pin9", [probe_neck, probe_end], 4.0, red)
    _wire(
        design,
        paint,
        "08_scope_red_probe_cable",
        [probe_end, [-20.0, -70.0, 70.0], [40.0, -40.0, 55.0], [90.0, 14.0, 30.0]],
        1.8,
        red,
    )
    _box(
        design,
        paint,
        "09_scope_black_probe_gnd",
        [ground_node[0] - 3.0, ground_node[1] - 2.0, ground_node[2]],
        [6.0, 4.0, 3.0],
        black,
    )
    _wire(
        design,
        paint,
        "09_scope_black_probe_cable",
        [
            [ground_node[0], ground_node[1], ground_node[2] + 2.0],
            [-20.0, -75.0, 25.0],
            [40.0, -55.0, 18.0],
            [90.0, 14.0, 20.0],
        ],
        1.8,
        black,
    )

    _finish_paint(design, paint)
