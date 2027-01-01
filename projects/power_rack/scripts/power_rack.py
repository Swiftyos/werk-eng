"""Parametric 4-post gym power rack assembly built with headless SolidCraft.

Each structural component is created as its own named solid body so the 3D Build
viewer exposes individual selectable, hideable, and explodable parts.

Coordinate system (mm):
  - Z = 0: floor plane, Z = rack_height (~2150 mm): top of rack
  - X = 0: symmetric centerline; left side frame at X = -frame_half_x (-575 mm),
           right side frame at X = +frame_half_x (+575 mm)
  - Y = 500: front-to-rear centerline; front uprights at Y = 500 - rack_depth/2 (50 mm),
             rear uprights at Y = 500 + rack_depth/2 (950 mm), base rail Y in [0, 1000]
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
    *,
    operation: str = "new",
    body_name: str | None = None,
    targets: list[str] | None = None,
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
    if targets is not None:
        kwargs["targets"] = targets
    design.call("solid.box", **kwargs)


def _build_side_frame(
    design: Design,
    side: str,
    cx: float,
    w: float,
    t: float,
    sh: float,
    st: float,
    h: float,
    d: float,
    spotter_z: float,
) -> None:
    """Build one complete multi-part side frame centered at X = cx, Y = 500."""
    half_w = w / 2.0
    half_d = d / 2.0
    yc = 500.0
    base_overhang = 50.0
    jcup_z = 1400.0

    # 1. Base rail (hollow tube running front-to-rear along Y)
    base_name = f"base_rail_{side}"
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        yc - half_d - base_overhang,
        yc + half_d + base_overhang,
        0.0,
        w,
        operation="new",
        body_name=base_name,
    )
    _add_box(
        design,
        cx - half_w + t,
        cx + half_w - t,
        yc - half_d - base_overhang - 1.0,
        yc + half_d + base_overhang + 1.0,
        t,
        w - t,
        operation="cut",
        targets=[base_name],
    )

    # 2. Front and rear uprights (hollow square tubes with adjustment pin holes)
    for pos_name, uy in (("front", yc - half_d), ("rear", yc + half_d)):
        up_name = f"upright_{pos_name}_{side}"
        _add_box(
            design,
            cx - half_w,
            cx + half_w,
            uy - half_w,
            uy + half_w,
            w,
            h - w,
            operation="new",
            body_name=up_name,
        )
        _add_box(
            design,
            cx - half_w + t,
            cx + half_w - t,
            uy - half_w + t,
            uy + half_w - t,
            w - 1.0,
            h - w + 1.0,
            operation="cut",
            targets=[up_name],
        )
        hole_half = 8.0
        for z_hole in range(400, 1850, 100):
            if abs(z_hole - spotter_z) < sh + 20.0 or (pos_name == "front" and abs(z_hole - jcup_z) < 70.0):
                continue
            _add_box(
                design,
                cx - hole_half,
                cx + hole_half,
                uy - half_w - 5.0,
                uy + half_w + 5.0,
                z_hole - hole_half,
                z_hole + hole_half,
                operation="cut",
                targets=[up_name],
            )

    # 3. Top side rail (hollow tube connecting front & rear uprights at Z = h - w..h)
    top_name = f"top_rail_{side}"
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        yc - half_d - half_w,
        yc + half_d + half_w,
        h - w,
        h,
        operation="new",
        body_name=top_name,
    )
    _add_box(
        design,
        cx - half_w + t,
        cx + half_w - t,
        yc - half_d - half_w - 1.0,
        yc + half_d + half_w + 1.0,
        h - w + t,
        h - t,
        operation="cut",
        targets=[top_name],
    )

    # 4. Safety spotter bar (hollow rectangular HSS beam spanning front-to-rear uprights)
    half_sw = 0.25 * w
    spotter_name = f"spotter_bar_{side}"
    _add_box(
        design,
        cx - half_sw,
        cx + half_sw,
        yc - half_d + half_w,
        yc + half_d - half_w,
        spotter_z - sh,
        spotter_z,
        operation="new",
        body_name=spotter_name,
    )
    _add_box(
        design,
        cx - half_sw + st,
        cx + half_sw - st,
        yc - half_d + half_w - 1.0,
        yc + half_d - half_w + 1.0,
        spotter_z - sh + st,
        spotter_z - st,
        operation="cut",
        targets=[spotter_name],
    )

    # 5. Front & rear footplates (distinct bolted base plates)
    fp_w = w + 60.0
    fp_l = 120.0
    fp_t = 8.0
    _add_box(
        design,
        cx - fp_w / 2.0,
        cx + fp_w / 2.0,
        yc - half_d - base_overhang - 10.0,
        yc - half_d - base_overhang - 10.0 + fp_l,
        0.0,
        fp_t,
        operation="new",
        body_name=f"footplate_front_{side}",
    )
    _add_box(
        design,
        cx - fp_w / 2.0,
        cx + fp_w / 2.0,
        yc + half_d + base_overhang + 10.0 - fp_l,
        yc + half_d + base_overhang + 10.0,
        0.0,
        fp_t,
        operation="new",
        body_name=f"footplate_rear_{side}",
    )

    # 6. Base corner reinforcement gussets
    g_size = 40.0
    g_thick = max(6.0, 2.0 * t)
    for pos_name, gy0, gy1 in (
        ("front", yc - half_d + half_w, yc - half_d + half_w + g_size),
        ("rear", yc + half_d - half_w - g_size, yc + half_d - half_w),
    ):
        _add_box(
            design,
            cx - g_thick / 2.0,
            cx + g_thick / 2.0,
            gy0,
            gy1,
            w,
            w + g_size,
            operation="new",
            body_name=f"gusset_{pos_name}_{side}",
        )

    # 7. J-cup barbell hook (single multi-feature body on front upright)
    jcup_name = f"jcup_{side}"
    _add_box(
        design,
        cx - half_w - 6.0,
        cx + half_w + 6.0,
        yc - half_d - half_w - 8.0,
        yc - half_d + half_w + 8.0,
        jcup_z - 55.0,
        jcup_z + 55.0,
        operation="new",
        body_name=jcup_name,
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
        targets=[jcup_name],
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
        targets=[jcup_name],
    )
    # Cut interior upright sleeve clearance in J-cup
    _add_box(
        design,
        cx - half_w - 0.5,
        cx + half_w + 0.5,
        yc - half_d - half_w - 0.5,
        yc - half_d + half_w + 0.5,
        jcup_z - 56.0,
        jcup_z + 56.0,
        operation="cut",
        targets=[jcup_name],
    )


def build(parameters: dict[str, Quantity], design: Design) -> None:
    """Build the complete 23-part 4-post gym power rack assembly."""
    w = float(parameters["tube_width"].to("mm").magnitude)
    t = float(parameters["wall_thickness"].to("mm").magnitude)
    sh = float(parameters["spotter_height"].to("mm").magnitude)
    st = float(parameters["spotter_wall"].to("mm").magnitude)
    h = float(parameters["rack_height"].to("mm").magnitude)
    d = float(parameters["rack_depth"].to("mm").magnitude)
    half_x = float(parameters["frame_half_x"].to("mm").magnitude)
    spotter_z = float(parameters["spotter_z"].to("mm").magnitude)

    if min(w, t, sh, st, h, d, half_x, spotter_z) <= 0:
        raise ValueError("All power rack dimensions must be positive")
    if 2.0 * t >= w or 2.0 * st >= min(w, sh):
        raise ValueError("Wall thickness must be less than half the tube cross-section")

    half_w = w / 2.0
    half_d = d / 2.0
    yc = 500.0

    # Left and right side frames (10 distinct parts each)
    _build_side_frame(design, "left", -half_x, w, t, sh, st, h, d, spotter_z)
    _build_side_frame(design, "right", +half_x, w, t, sh, st, h, d, spotter_z)

    # Rear base crossmember (hollow tube spanning between left & right rear base rails)
    _add_box(
        design,
        -half_x + half_w,
        +half_x - half_w,
        yc + half_d - half_w,
        yc + half_d + half_w,
        0.0,
        w,
        operation="new",
        body_name="crossmember_base_rear",
    )
    _add_box(
        design,
        -half_x + half_w - 1.0,
        +half_x - half_w + 1.0,
        yc + half_d - half_w + t,
        yc + half_d + half_w - t,
        t,
        w - t,
        operation="cut",
        targets=["crossmember_base_rear"],
    )

    # Rear top crossmember
    _add_box(
        design,
        -half_x + half_w,
        +half_x - half_w,
        yc + half_d - half_w,
        yc + half_d + half_w,
        h - w,
        h,
        operation="new",
        body_name="crossmember_top_rear",
    )
    _add_box(
        design,
        -half_x + half_w - 1.0,
        +half_x - half_w + 1.0,
        yc + half_d - half_w + t,
        yc + half_d + half_w - t,
        h - w + t,
        h - t,
        operation="cut",
        targets=["crossmember_top_rear"],
    )

    # Front cylindrical pull-up bar (32 mm OD steel bar between front uprights)
    design.call(
        "solid.cylinder",
        diameter=32.0,
        height=2.0 * (half_x - half_w),
        base=[-half_x + half_w, yc - half_d, h - half_w],
        axis="X",
        operation="new",
        body_name="pullup_bar",
    )

    # ── Olympic Barbell (20 kg IWF standard) + 180 kg Bumper Plates = 200 kg total ──
    # Positioned at mid-span (Y = yc = 500 mm) resting directly on the two spotter bars (Z_center = spotter_z + 14 mm)
    bar_y = yc
    bar_z = spotter_z + 14.0

    # Central 28 mm spring-steel shaft (1310 mm between collar shoulders)
    design.call(
        "solid.cylinder",
        diameter=28.0,
        height=1310.0,
        base=[-655.0, bar_y, bar_z],
        axis="X",
        operation="new",
        body_name="olympic_bar_shaft",
    )

    # Left & right collar shoulders (Ø75 mm x 30 mm) and loadable 50 mm sleeves (415 mm each)
    for side, sign in (("left", -1.0), ("right", +1.0)):
        c_x0 = -685.0 if sign < 0 else 655.0
        design.call(
            "solid.cylinder",
            diameter=75.0,
            height=30.0,
            base=[c_x0, bar_y, bar_z],
            axis="X",
            operation="new",
            body_name=f"olympic_collar_{side}",
        )
        s_x0 = -1100.0 if sign < 0 else 685.0
        design.call(
            "solid.cylinder",
            diameter=50.0,
            height=415.0,
            base=[s_x0, bar_y, bar_z],
            axis="X",
            operation="new",
            body_name=f"olympic_sleeve_{side}",
        )

        # 90 kg of bumper plates per sleeve: 3 x 25 kg (Ø450 mm, 45 mm thick) + 1 x 15 kg (Ø450 mm, 32 mm thick)
        plate_specs = [
            ("25kg_1", 450.0, 45.0),
            ("25kg_2", 450.0, 45.0),
            ("25kg_3", 450.0, 45.0),
            ("15kg", 450.0, 32.0),
        ]
        offset = 688.0
        for pname, pdia, pthick in plate_specs:
            px0 = -(offset + pthick) if sign < 0 else offset
            design.call(
                "solid.cylinder",
                diameter=pdia,
                height=pthick,
                base=[px0, bar_y, bar_z],
                axis="X",
                operation="new",
                body_name=f"olympic_plate_{side}_{pname}",
            )
            offset += pthick + 2.0

        # Lock collar outboard of the plates (Ø76 mm x 35 mm)
        lx0 = -(offset + 35.0) if sign < 0 else offset
        design.call(
            "solid.cylinder",
            diameter=76.0,
            height=35.0,
            base=[lx0, bar_y, bar_z],
            axis="X",
            operation="new",
            body_name=f"olympic_lock_{side}",
        )
