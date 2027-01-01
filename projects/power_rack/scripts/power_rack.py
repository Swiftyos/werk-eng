"""Parametric 4-post gym power rack assembly built with headless SolidCraft.

Assembly & Explode-View Fidelity:
  - Every welded sub-assembly is ONE unified solid body (so Explode View never
    breaks welded brackets, flanges, or cradles in half):
      * base_rail_{side}: hollow 60x60x2.5 SHS + welded front/rear footplates
      * upright_{front|rear}_{side}: hollow 60x60x2.5 SHS with Ø18 mm round holes (50 mm pitch)
      * top_rail_{side}: hollow 60x60x2.5 SHS
      * spotter_bar_{side}: hollow 30x75x4.5 RHS + welded open-back C-channel end brackets
      * jcup_{side}: welded open-back 3-sided C-channel + barbell cradle + retaining lip
      * crossmember_{base|top}_rear: hollow 60x60x2.5 SHS + welded bolted end-flange plates
      * pullup_bar: Ø32 mm solid steel bar + welded end-flange plates
      * gusset_{base|top}_{front|rear}_{side}_{0|1}: bolted 6 mm steel cheek plates
      * olympic_bar: Ø28 mm shaft + collars + Ø50 mm sleeves (plates & lock collars separate)
  - Every removable fastener (M12 bolts + washers + nuts, Ø16 mm locking pins) is
    its own distinct body passing through a matching drilled clearance hole in every
    plate and tube it clamps.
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


def _add_bolt(
    design: Design,
    name: str,
    base: list[float],
    axis: str,
    grip_length: float,
    *,
    drill_targets: list[str] | None = None,
    shank_d: float = 12.0,
    clearance_d: float = 13.0,
    head_d: float = 21.0,
    head_h: float = 8.0,
    washer_d: float = 24.0,
    washer_t: float = 2.5,
) -> None:
    """Drill matching clearance holes in clamped parts and create a distinct M12 bolt+nut body."""
    idx = {"X": 0, "Y": 1, "Z": 2}[axis.upper()]

    def _pt(offset: float) -> list[float]:
        p = list(base)
        p[idx] += offset
        return p

    # Drill round clearance holes through every clamped plate/tube first
    if drill_targets:
        design.call(
            "solid.cylinder",
            diameter=clearance_d,
            height=grip_length + 8.0,
            base=_pt(-4.0),
            axis=axis,
            operation="cut",
            targets=drill_targets,
        )

    # Bolt head (distinct body)
    design.call(
        "solid.cylinder",
        diameter=head_d,
        height=head_h,
        base=_pt(-head_h - washer_t),
        axis=axis,
        operation="new",
        body_name=name,
    )
    # Head washer + shank + nut washer + nut joined strictly to this bolt body
    design.call(
        "solid.cylinder",
        diameter=washer_d,
        height=washer_t + 0.5,
        base=_pt(-washer_t - 0.5),
        axis=axis,
        operation="join",
        targets=[name],
    )
    design.call(
        "solid.cylinder",
        diameter=shank_d,
        height=grip_length + washer_t + head_h + 4.0,
        base=_pt(-1.0),
        axis=axis,
        operation="join",
        targets=[name],
    )
    design.call(
        "solid.cylinder",
        diameter=washer_d,
        height=washer_t + 0.5,
        base=_pt(grip_length - 0.2),
        axis=axis,
        operation="join",
        targets=[name],
    )
    design.call(
        "solid.cylinder",
        diameter=head_d,
        height=head_h,
        base=_pt(grip_length + washer_t - 0.2),
        axis=axis,
        operation="join",
        targets=[name],
    )


def _add_locking_pin(
    design: Design,
    name: str,
    base: list[float],
    axis: str,
    pin_length: float,
    *,
    drill_targets: list[str] | None = None,
    pin_d: float = 16.0,
    clearance_d: float = 18.0,
    knob_d: float = 28.0,
    knob_h: float = 16.0,
) -> None:
    """Drill matching Ø18 mm hole in bracket if needed and create a removable Ø16 mm locking pin."""
    idx = {"X": 0, "Y": 1, "Z": 2}[axis.upper()]
    if drill_targets:
        p_drill = list(base)
        p_drill[idx] -= 4.0
        design.call(
            "solid.cylinder",
            diameter=clearance_d,
            height=pin_length + 8.0,
            base=p_drill,
            axis=axis,
            operation="cut",
            targets=drill_targets,
        )
    p_knob = list(base)
    p_knob[idx] -= knob_h
    design.call(
        "solid.cylinder",
        diameter=knob_d,
        height=knob_h + 1.0,
        base=p_knob,
        axis=axis,
        operation="new",
        body_name=name,
    )
    design.call(
        "solid.cylinder",
        diameter=pin_d,
        height=pin_length,
        base=base,
        axis=axis,
        operation="join",
        targets=[name],
    )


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
    """Build one complete bolted side frame centered at X = cx, Y = 500."""
    half_w = w / 2.0
    half_d = d / 2.0
    yc = 500.0
    base_overhang = 50.0
    jcup_z = 1400.0
    hole_d = 18.0

    # 1. Base rail (hollow tube + welded front & rear footplates as ONE welded part)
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
    fp_w = w + 60.0
    fp_l = 120.0
    fp_t = 8.0
    for y0_fp in (
        yc - half_d - base_overhang - 10.0,
        yc + half_d + base_overhang + 10.0 - fp_l,
    ):
        _add_box(
            design,
            cx - fp_w / 2.0,
            cx + fp_w / 2.0,
            y0_fp,
            y0_fp + fp_l,
            0.0,
            fp_t,
            operation="join",
            targets=[base_name],
        )
    # Cut hollow bore through base rail (above footplate thickness)
    _add_box(
        design,
        cx - half_w + t,
        cx + half_w - t,
        yc - half_d - base_overhang - 1.0,
        yc + half_d + base_overhang + 1.0,
        max(t, fp_t),
        w - t,
        operation="cut",
        targets=[base_name],
    )
    # M12 floor anchor bolts with drilled holes in the footplates
    for pos_name, y0_fp in (
        ("front", yc - half_d - base_overhang - 10.0),
        ("rear", yc + half_d + base_overhang + 10.0 - fp_l),
    ):
        for bx_idx, bx_off in enumerate((-fp_w / 2.0 + 18.0, fp_w / 2.0 - 18.0)):
            _add_bolt(
                design,
                f"bolt_foot_{pos_name}_{side}_{bx_idx}",
                [cx + bx_off, y0_fp + fp_l / 2.0, 0.0],
                "Z",
                fp_t,
                drill_targets=[base_name],
            )

    # 2. Front and rear uprights (hollow square tubes with Ø18 mm round drilled holes on 50 mm pitch)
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
        for z_hole in range(350, 1850, 50):
            design.call(
                "solid.cylinder",
                diameter=hole_d,
                height=w + 14.0,
                base=[cx, uy - half_w - 7.0, float(z_hole)],
                axis="Y",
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

    # 4. Repositionable safety spotter bar: ONE welded body (hollow RHS + front & rear C-channel end brackets)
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
        yc - half_d + half_w + 2.0,
        yc + half_d - half_w - 2.0,
        spotter_z - sh + st,
        spotter_z - st,
        operation="cut",
        targets=[spotter_name],
    )
    pin_z_spot = spotter_z - 50.0
    for pos_name, uy, y_dir in (("front", yc - half_d, 1.0), ("rear", yc + half_d, -1.0)):
        y_inner = uy + y_dir * half_w
        y_outer = uy - y_dir * (half_w - 6.0)
        y0_br, y1_br = min(y_inner, y_outer), max(y_inner, y_outer)
        # Welded end plate (overlaps beam end by 2 mm for clean boolean union)
        _add_box(
            design,
            cx - half_w - 6.0,
            cx + half_w + 6.0,
            y_inner - 1.0 if y_dir > 0 else y_inner - 7.0,
            y_inner + 7.0 if y_dir > 0 else y_inner + 1.0,
            spotter_z - sh - 10.0,
            spotter_z + 10.0,
            operation="join",
            targets=[spotter_name],
        )
        # Welded left & right C-channel cheeks (open on outer face so spotter bar lifts off upright)
        for sx in (-1.0, 1.0):
            x0_c = cx + sx * half_w if sx > 0 else cx - half_w - 6.0
            x1_c = cx + sx * (half_w + 6.0) if sx > 0 else cx - half_w
            _add_box(
                design,
                x0_c,
                x1_c,
                y0_br,
                y1_br,
                spotter_z - sh - 10.0,
                spotter_z + 10.0,
                operation="join",
                targets=[spotter_name],
            )
        # Removable Ø16 mm locking pin passing through drilled Ø18 mm hole in bracket & upright
        _add_locking_pin(
            design,
            f"spotter_pin_{pos_name}_{side}",
            [cx, uy - half_w - 10.0, pin_z_spot],
            "Y",
            w + 20.0,
            drill_targets=[spotter_name],
            pin_d=16.0,
        )

    # 5. Bolted side gusset cheek plates & M12 through-bolts (with drilled clearance holes in plates & tubes!)
    plate_t = 6.0
    for pos_name, uy, y_in_dir in (("front", yc - half_d, 1.0), ("rear", yc + half_d, -1.0)):
        up_name = f"upright_{pos_name}_{side}"
        gy0 = uy - half_w if y_in_dir > 0 else uy + half_w - 130.0
        gy1 = uy - half_w + 130.0 if y_in_dir > 0 else uy + half_w
        base_plates: list[str] = []
        top_plates: list[str] = []
        for face_idx, sx in enumerate((-1.0, 1.0)):
            px0 = cx - half_w - plate_t if sx < 0 else cx + half_w
            px1 = cx - half_w if sx < 0 else cx + half_w + plate_t
            bp_name = f"gusset_base_{pos_name}_{side}_{face_idx}"
            tp_name = f"gusset_top_{pos_name}_{side}_{face_idx}"
            base_plates.append(bp_name)
            top_plates.append(tp_name)
            _add_box(design, px0, px1, gy0, gy1, 4.0, w + 75.0, operation="new", body_name=bp_name)
            _add_box(design, px0, px1, gy0, gy1, h - w - 75.0, h - 4.0, operation="new", body_name=tp_name)

        grip_x = w + 2.0 * plate_t
        x_bolt0 = cx - half_w - plate_t
        _add_bolt(design, f"bolt_base_rail_{pos_name}_{side}_0", [x_bolt0, uy, w * 0.5], "X", grip_x, drill_targets=[base_name, *base_plates])
        _add_bolt(design, f"bolt_base_rail_{pos_name}_{side}_1", [x_bolt0, uy + y_in_dir * 65.0, w * 0.5], "X", grip_x, drill_targets=[base_name, *base_plates])
        _add_bolt(design, f"bolt_base_up_{pos_name}_{side}_0", [x_bolt0, uy, w + 42.0], "X", grip_x, drill_targets=[up_name, *base_plates])

        _add_bolt(design, f"bolt_top_rail_{pos_name}_{side}_0", [x_bolt0, uy, h - w * 0.5], "X", grip_x, drill_targets=[top_name, *top_plates])
        _add_bolt(design, f"bolt_top_rail_{pos_name}_{side}_1", [x_bolt0, uy + y_in_dir * 65.0, h - w * 0.5], "X", grip_x, drill_targets=[top_name, *top_plates])
        _add_bolt(design, f"bolt_top_up_{pos_name}_{side}_0", [x_bolt0, uy, h - w - 42.0], "X", grip_x, drill_targets=[up_name, *top_plates])

    # 6. Repositionable J-cup squat hook: ONE welded body (open-back C-channel + cradle + retaining lip) + separate Ø16 mm pin
    uy_front = yc - half_d
    br_t = 8.0
    jcup_name = f"jcup_{side}"
    # Front plate
    _add_box(
        design,
        cx - half_w - br_t,
        cx + half_w + br_t,
        uy_front - half_w - br_t,
        uy_front - half_w,
        jcup_z - 55.0,
        jcup_z + 55.0,
        operation="new",
        body_name=jcup_name,
    )
    # Left & right open-back C-channel cheeks (overlap front plate by 2 mm for solid boolean union)
    for sx in (-1.0, 1.0):
        x0_c = cx - half_w - br_t if sx < 0 else cx + half_w
        x1_c = cx - half_w if sx < 0 else cx + half_w + br_t
        _add_box(
            design,
            x0_c,
            x1_c,
            uy_front - half_w - br_t,
            uy_front + half_w - 8.0,
            jcup_z - 55.0,
            jcup_z + 55.0,
            operation="join",
            targets=[jcup_name],
        )
    # Welded lower barbell cradle shelf (overlaps front plate by 2 mm)
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        uy_front - half_w - 75.0,
        uy_front - half_w - br_t + 2.0,
        jcup_z - 55.0,
        jcup_z - 40.0,
        operation="join",
        targets=[jcup_name],
    )
    # Welded front retaining lip
    _add_box(
        design,
        cx - half_w,
        cx + half_w,
        uy_front - half_w - 75.0,
        uy_front - half_w - 60.0,
        jcup_z - 55.0,
        jcup_z - 10.0,
        operation="join",
        targets=[jcup_name],
    )
    # Removable Ø16 mm locking pin passing through drilled Ø18 mm hole in J-cup front plate & upright
    _add_locking_pin(
        design,
        f"jcup_pin_{side}",
        [cx, uy_front - half_w - br_t, jcup_z],
        "Y",
        w + br_t + 16.0,
        drill_targets=[jcup_name],
        pin_d=16.0,
    )


def build(parameters: dict[str, Quantity], design: Design) -> None:
    """Build the complete bolted, repositionable 4-post gym power rack + 200 kg Olympic barbell."""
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
    flange_t = 8.0

    # Left and right bolted side frames
    _build_side_frame(design, "left", -half_x, w, t, sh, st, h, d, spotter_z)
    _build_side_frame(design, "right", +half_x, w, t, sh, st, h, d, spotter_z)

    # Rear base & top crossmembers (each with welded end-flanges as ONE part + M12 through-bolts with drilled holes)
    for tag, z0_cm, z1_cm in (("base", 0.0, w), ("top", h - w, h)):
        cm_name = f"crossmember_{tag}_rear"
        _add_box(
            design,
            -half_x + half_w + flange_t - 1.0,
            +half_x - half_w - flange_t + 1.0,
            yc + half_d - half_w,
            yc + half_d + half_w,
            z0_cm,
            z1_cm,
            operation="new",
            body_name=cm_name,
        )
        # Welded end flanges joined onto the crossmember
        for side, sign in (("left", -1.0), ("right", 1.0)):
            fx0 = -half_x + half_w if sign < 0 else +half_x - half_w - flange_t
            _add_box(
                design,
                fx0,
                fx0 + flange_t,
                yc + half_d - half_w - 10.0,
                yc + half_d + half_w + 10.0,
                z0_cm - 4.0 if tag == "top" else 2.0,
                z1_cm + 4.0 if tag == "base" else h - 2.0,
                operation="join",
                targets=[cm_name],
            )
        # Cut hollow bore inside crossmember tube (stopping short of welded end flanges)
        _add_box(
            design,
            -half_x + half_w + flange_t + 1.0,
            +half_x - half_w - flange_t - 1.0,
            yc + half_d - half_w + t,
            yc + half_d + half_w - t,
            z0_cm + t,
            z1_cm - t,
            operation="cut",
            targets=[cm_name],
        )
        # M12 bolts clamping end flanges to side rails (with drilled clearance holes)
        for side, sign in (("left", -1.0), ("right", 1.0)):
            rail_name = f"base_rail_{side}" if tag == "base" else f"top_rail_{side}"
            bx0 = -half_x - half_w if sign < 0 else +half_x - half_w - flange_t
            for bi, by_off in enumerate((-18.0, 18.0)):
                _add_bolt(
                    design,
                    f"bolt_cm_{tag}_{side}_{bi}",
                    [bx0, yc + half_d + by_off, (z0_cm + z1_cm) * 0.5],
                    "X",
                    w + flange_t,
                    drill_targets=[cm_name, rail_name],
                )

    # Front cylindrical pull-up bar (ONE welded body: Ø32 mm bar + end flanges) + M12 bolts with drilled holes
    design.call(
        "solid.cylinder",
        diameter=32.0,
        height=2.0 * (half_x - half_w - flange_t + 1.0),
        base=[-half_x + half_w + flange_t - 1.0, yc - half_d, h - half_w],
        axis="X",
        operation="new",
        body_name="pullup_bar",
    )
    for side, sign in (("left", -1.0), ("right", 1.0)):
        fx0 = -half_x + half_w if sign < 0 else +half_x - half_w - flange_t
        _add_box(
            design,
            fx0,
            fx0 + flange_t,
            yc - half_d - half_w,
            yc - half_d + half_w,
            h - w - 12.0,
            h - 4.0,
            operation="join",
            targets=["pullup_bar"],
        )
        bx0 = -half_x - half_w if sign < 0 else +half_x - half_w - flange_t
        for bi, by_off in enumerate((-16.0, 16.0)):
            _add_bolt(
                design,
                f"bolt_pullup_{side}_{bi}",
                [bx0, yc - half_d + by_off, h - half_w],
                "X",
                w + flange_t,
                drill_targets=["pullup_bar", f"top_rail_{side}"],
            )

    # ── Olympic Barbell (ONE assembled bar body + separate removable bumper plates & lock collars) ──
    bar_y = yc
    bar_z = spotter_z + 14.0

    design.call(
        "solid.cylinder",
        diameter=28.0,
        height=1312.0,
        base=[-656.0, bar_y, bar_z],
        axis="X",
        operation="new",
        body_name="olympic_bar",
    )
    for side, sign in (("left", -1.0), ("right", +1.0)):
        c_x0 = -685.0 if sign < 0 else 655.0
        design.call(
            "solid.cylinder",
            diameter=75.0,
            height=30.0,
            base=[c_x0, bar_y, bar_z],
            axis="X",
            operation="join",
            targets=["olympic_bar"],
        )
        s_x0 = -1100.0 if sign < 0 else 684.0
        design.call(
            "solid.cylinder",
            diameter=50.0,
            height=416.0,
            base=[s_x0, bar_y, bar_z],
            axis="X",
            operation="join",
            targets=["olympic_bar"],
        )

        # Removable bumper plates (3 x 25 kg + 1 x 15 kg per side) with Ø50.5 mm center bore
        plate_specs = [
            ("25kg_1", 450.0, 45.0),
            ("25kg_2", 450.0, 45.0),
            ("25kg_3", 450.0, 45.0),
            ("15kg", 450.0, 32.0),
        ]
        offset = 688.0
        for pname, pdia, pthick in plate_specs:
            px0 = -(offset + pthick) if sign < 0 else offset
            body = f"olympic_plate_{side}_{pname}"
            design.call(
                "solid.cylinder",
                diameter=pdia,
                height=pthick,
                base=[px0, bar_y, bar_z],
                axis="X",
                operation="new",
                body_name=body,
            )
            design.call(
                "solid.cylinder",
                diameter=51.0,
                height=pthick + 4.0,
                base=[px0 - 2.0, bar_y, bar_z],
                axis="X",
                operation="cut",
                targets=[body],
            )
            offset += pthick + 2.0

        lx0 = -(offset + 35.0) if sign < 0 else offset
        lock_name = f"olympic_lock_{side}"
        design.call(
            "solid.cylinder",
            diameter=76.0,
            height=35.0,
            base=[lx0, bar_y, bar_z],
            axis="X",
            operation="new",
            body_name=lock_name,
        )
        design.call(
            "solid.cylinder",
            diameter=51.0,
            height=39.0,
            base=[lx0 - 2.0, bar_y, bar_z],
            axis="X",
            operation="cut",
            targets=[lock_name],
        )
