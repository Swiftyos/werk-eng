"""Parametric unified watertight left side frame for CalculiX 3D FEA.

Built at the EXACT same world coordinates as the left side frame of power_rack.py
(centered at X = -frame_half_x = -575 mm, Y in [-500, +500], Z in [0, 2150])
so the 3D Build Simulation tab overlays the FEA stress mesh directly on top of
the ghosted full 4-post power rack.
"""

from typing import Any, Protocol

from pint import Quantity


class Design(Protocol):
    def call(self, command: str, **params: Any) -> dict[str, Any]: ...


def _add_box(
    design: Design,
    x0: float,
    x1: float,
    y0: float,
    y1: float,
    z0: float,
    z1: float,
    operation: str = "join",
    body_name: str | None = None,
) -> None:
    kwargs: dict[str, Any] = {
        "length": x1 - x0,
        "width": y1 - y0,
        "height": z1 - z0,
        "corner": [x0, y0, z0],
        "operation": operation,
    }
    if body_name is not None:
        kwargs["body_name"] = body_name
    design.call("solid.box", **kwargs)


def build(parameters: dict[str, Quantity], design: Design) -> None:
    """Build ONE connected watertight hollow-tube side frame solid for FEA."""
    w = float(parameters["tube_width"].to("mm").magnitude)
    t = float(parameters["wall_thickness"].to("mm").magnitude)
    sh = float(parameters["spotter_height"].to("mm").magnitude)
    st = float(parameters["spotter_wall"].to("mm").magnitude)
    h = float(parameters["rack_height"].to("mm").magnitude)
    d = float(parameters["rack_depth"].to("mm").magnitude)
    half_x = float(parameters["frame_half_x"].to("mm").magnitude)
    spotter_z = float(parameters["spotter_z"].to("mm").magnitude)

    if min(w, t, sh, st, h, d, half_x, spotter_z) <= 0:
        raise ValueError("All side frame dimensions must be positive")
    if 2.0 * t >= w or 2.0 * st >= min(w, sh):
        raise ValueError("Wall thickness must be less than half the tube cross-section")

    cx = -half_x
    yc = 500.0
    half_w = w / 2.0
    half_d = d / 2.0
    base_overhang = 50.0

    # 1. Outer solid members joined into ONE body
    # Base rail (Z = 0 .. w)
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        yc - half_d - base_overhang,
        yc + half_d + base_overhang,
        0.0,
        w,
        operation="new",
        body_name="side_frame_fea",
    )
    # Front upright (Y = -d/2 - w/2 .. -d/2 + w/2, Z = 0 .. h)
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        yc - half_d - half_w,
        yc - half_d + half_w,
        0.0,
        h,
        operation="join",
    )
    # Rear upright (Y = +d/2 - w/2 .. +d/2 + w/2, Z = 0 .. h)
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        yc + half_d - half_w,
        yc + half_d + half_w,
        0.0,
        h,
        operation="join",
    )
    # Top side rail (Z = h - w .. h)
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        yc - half_d - half_w,
        yc + half_d + half_w,
        h - w,
        h,
        operation="join",
    )
    # Safety spotter bar (pin-mounted width = 0.5 * tube_width, top face at Z = spotter_z)
    half_sw = 0.25 * w
    _add_box(
        design,
        cx - half_sw,
        cx + half_sw,
        yc - half_d + half_w - 5.0,
        yc + half_d - half_w + 5.0,
        spotter_z - sh,
        spotter_z,
        operation="join",
    )

    # Corner reinforcement gussets at base-to-upright junctions
    g_size = 40.0
    g_thick = max(6.0, 2.0 * t)
    for y_sign in (-1.0, 1.0):
        gy0 = (yc - half_d + half_w - 2.0) if y_sign < 0 else (yc + half_d - half_w - g_size)
        gy1 = (yc - half_d + half_w + g_size) if y_sign < 0 else (yc + half_d - half_w + 2.0)
        _add_box(
            design,
            cx - g_thick / 2.0,
            cx + g_thick / 2.0,
            gy0,
            gy1,
            w - 2.0,
            w + g_size,
            operation="join",
        )

    # Squat hook (J-cup) mounted on front upright at exact power_rack.py coordinates
    jcup_z = 1400.0
    _add_box(
        design,
        cx - half_w - 6.0,
        cx + half_w + 6.0,
        yc - half_d - half_w - 8.0,
        yc - half_d + half_w + 8.0,
        jcup_z - 55.0,
        jcup_z + 55.0,
        operation="join",
    )
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        yc - half_d - half_w - 75.0,
        yc - half_d - half_w + 2.0,
        jcup_z - 55.0,
        jcup_z - 40.0,
        operation="join",
    )
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        yc - half_d - half_w - 75.0,
        yc - half_d - half_w - 60.0,
        jcup_z - 55.0,
        jcup_z - 10.0,
        operation="join",
    )

    # 2. Hollow interior bores (strictly enclosed inside outer walls)
    # Front upright bore
    _add_box(
        design,
        cx - half_w + t,
        cx + half_w - t,
        yc - half_d - half_w + t,
        yc - half_d + half_w - t,
        w,
        h - w,
        operation="cut",
    )
    # Rear upright bore
    _add_box(
        design,
        cx - half_w + t,
        cx + half_w - t,
        yc + half_d - half_w + t,
        yc + half_d + half_w - t,
        w,
        h - w,
        operation="cut",
    )
    # Base rail bore
    _add_box(
        design,
        cx - half_w + t,
        cx + half_w - t,
        yc - half_d + half_w,
        yc + half_d - half_w,
        t,
        w - t,
        operation="cut",
    )
    # Top rail bore
    _add_box(
        design,
        cx - half_w + t,
        cx + half_w - t,
        yc - half_d + half_w,
        yc + half_d - half_w,
        h - w + t,
        h - t,
        operation="cut",
    )
    # Safety spotter bar bore
    _add_box(
        design,
        cx - half_sw + st,
        cx + half_sw - st,
        yc - half_d + half_w + t,
        yc + half_d - half_w - t,
        spotter_z - sh + st,
        spotter_z - st,
        operation="cut",
    )
