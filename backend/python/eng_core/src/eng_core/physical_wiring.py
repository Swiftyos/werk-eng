"""Resolve physical harness intent to world-space millimetres without mutating YAML."""

from __future__ import annotations

import math
from typing import Any

from .adapters.wire_router import route_wire

Data = dict[str, Any]
# Illustrative design envelopes, not manufacturer ratings.
PROFILES = {
    "silicone_18awg": (18, 2.3, 12, "round"),
    "pvc_22awg": (22, 1.7, 9, "round"),
    "twisted_pair": (24, 3.6, 20, "twisted"),
    "ribbon": (28, 8, 16, "ribbon"),
    "coax": (26, 2.8, 28, "coax"),
}


def number(value: Any) -> float:
    n = float(value)
    if not math.isfinite(n) or n < 0:
        raise ValueError("Expected finite nonnegative dimension")
    return n


def xyz(value: Any) -> list[float]:
    if (
        not isinstance(value, list)
        or len(value) != 3
        or not all(math.isfinite(float(x)) for x in value)
    ):
        raise ValueError("Expected finite [x, y, z]")
    return list(map(float, value))


def transform(item: Data, frames: Data) -> Data:
    frame = frames[item["frame"]] if "frame" in item else {}
    origin = xyz(frame.get("position_mm", [0, 0, 0]))
    angles = xyz(frame.get("rotation_deg", [0, 0, 0]))

    def rotate(v: Any) -> list[float]:
        p = xyz(v)
        for axis, angle in enumerate(angles):
            a, b = (axis + 1) % 3, (axis + 2) % 3
            c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
            p[a], p[b] = c * p[a] - s * p[b], s * p[a] + c * p[b]
        return p

    result = dict(
        item,
        position_mm=[
            a + b for a, b in zip(origin, rotate(item["position_mm"]), strict=True)
        ],
    )
    if "direction" in item:
        result["direction"] = rotate(item["direction"])
        if not math.hypot(*result["direction"]):
            raise ValueError("Direction must be nonzero")
    if "lane_axis" in item:
        result["lane_axis"] = rotate(item["lane_axis"])
    return result


def resolve_profiles(document: Data) -> Data:
    profiles = document.get("physical", {}).get("profiles", {})
    wires = []
    for w in document.get("wires", []):
        kind = w.get("type")
        defaults: Data = {}
        if kind in PROFILES:
            awg, od, bend, style = PROFILES[kind]
            defaults = dict(
                awg=awg, diameter_mm=od, min_bend_radius_mm=bend, style=style
            )
        wires.append({**defaults, **profiles.get(kind, {}), **w})
    return dict(document, wires=wires)


def solve_physical(document: Data) -> Data:
    spec = document.get("physical", {})
    frames = spec.get("frames", {})
    ports = {k: transform(v, frames) for k, v in spec.get("ports", {}).items()}
    features = {k: transform(v, frames) for k, v in spec.get("features", {}).items()}
    obstacles = [
        dict(id=str(o["id"]), min=xyz(o["min"]), max=xyz(o["max"]))
        for o in spec.get("obstacles", [])
    ]
    issues: list[Data] = []
    unchecked = [
        "Mesh fit, tolerance, connector access, inter-wire clearance and bench continuity"
    ]
    if not obstacles:
        unchecked.append("Assembly collisions: no obstacle boxes")
    samples = spec.get("motion_samples", [])
    if not samples:
        unchecked.append("Motion: no sampled poses")
    wires = resolve_profiles(document)["wires"]
    by_id = {str(w.get("id") or f"W{i}"): w for i, w in enumerate(wires, 1)}
    if len(by_id) != len(wires):
        raise ValueError("Duplicate wire IDs")
    bundles: dict[str, Data] = {}
    for bundle in spec.get("bundles", []):
        for member in bundle["wires"]:
            if member in bundles or member not in by_id:
                raise ValueError(f"Duplicate or missing bundle member {member}")
            bundles[member] = bundle
    routes: list[Data] = []
    steps: list[Data] = []

    def resolve(wid: str, wire: Data) -> None:
        bundle = bundles.get(wid, {})
        cfg = {**bundle.get("route", {}), **wire.get("route", {})}
        start, end = str(wire["from"]), str(wire["to"])
        diameter = number(wire.get("diameter_mm", 0))
        bend = number(wire.get("min_bend_radius_mm", 0))
        net = str(wire.get("net", ""))
        route: Data = dict(
            id=wid,
            net=net,
            color=str(wire.get("color", "gray")),
            awg=wire.get("awg"),
            diameter_mm=diameter,
            style=wire.get("style", "round"),
            route=cfg,
            points=[],
            length_mm=0,
            cut_mm=0,
            issues=[],
            motion=[],
        )
        route.update({"from": start, "to": end})
        routes.append(route)

        def fail(code: str, message: str, **details: Any) -> None:
            finding = dict(wire=wid, code=code, message=message, **details)
            route["issues"].append(finding)
            issues.append(finding)

        if "awg" not in wire:
            fail("gauge", "Specify conductor AWG for electrical screening.")
        if wire.get("type") in PROFILES and not wire.get("source"):
            note = "Illustrative wire profiles: verify against datasheets"
            if note not in unchecked:
                unchecked.append(note)
        if not diameter or not bend:
            fail(
                "dimensions",
                "Supply diameter_mm and min_bend_radius_mm or a wire profile.",
            )
            return
        via = cfg.get("via", [])
        missing = [k for k in (start, end) if k not in ports] + [
            k for k in via if isinstance(k, str) and k not in features
        ]
        if missing:
            fail("missing_anchor", "Define ports or features: " + ", ".join(missing))
            return
        for key in (start, end):
            port = ports[key]
            if port.get("net") and net and port["net"].lstrip("/") != net.lstrip("/"):
                fail(
                    "pin_net",
                    f"{key} expects {port['net']}, not {net}.",
                    point=port["position_mm"],
                )
            if "allowed_awg" in port and wire.get("awg") not in port["allowed_awg"]:
                fail("terminal_gauge", f"Choose a supported gauge for {key}.")
        offset = 0.0
        if bundle:
            route.update(bundle=bundle["id"], covering=bundle.get("covering", "none"))
            members = bundle["wires"]
            pitch = max(number(by_id[m].get("diameter_mm", 0)) for m in members) + 0.2
            offset = (members.index(wid) - (len(members) - 1) / 2) * pitch
        controls = []
        bores = []
        for key in via:
            feature = features[key] if isinstance(key, str) else {}
            pos = xyz(feature["position_mm"] if feature else key)
            axis = xyz(feature.get("lane_axis", bundle.get("lane_axis", [0, 1, 0])))
            center = [pos[j] + offset * axis[j] for j in range(3)]
            if "direction" in feature:
                direction = feature["direction"]
                reach = number(feature.get("lead_mm", bend)) / math.hypot(*direction)
                controls.extend(
                    [
                        [
                            c + sign * d * reach
                            for c, d in zip(center, direction, strict=True)
                        ]
                        for sign in (-1, 1)
                    ]
                )
            else:
                controls.append(center)
            if "bore_mm" in feature:
                bores.append((key, pos, number(feature["bore_mm"])))
            if "bore_mm" in feature and diameter + 2 * abs(offset) > number(
                feature["bore_mm"]
            ):
                fail(
                    "clip_capacity",
                    f"Increase {key} bore or reduce bundle size.",
                    point=pos,
                )

        def solve(pose: Data, slack: float) -> Data:
            placed = {
                **ports,
                **{k: transform(v, frames) for k, v in pose.get("ports", {}).items()},
            }
            a, b = placed[start], placed[end]
            return route_wire(
                a["position_mm"],
                b["position_mm"],
                controls,
                pose.get("obstacles", obstacles),
                radius=diameter / 2,
                bend=bend,
                clearance=number(cfg.get("clearance_mm", spec.get("clearance_mm", 1))),
                grid=number(spec.get("grid_mm", 5)),
                mode=cfg.get("mode", "guided" if via else "auto"),
                slack_pct=slack,
                start_direction=a.get("direction"),
                end_direction=b.get("direction"),
            )

        result = solve({}, number(cfg.get("slack_pct", 0)))
        route["points"] = result["points"]
        route["length_mm"] = result["length_mm"]
        if route["length_mm"]:
            route["cut_mm"] = math.ceil(
                route["length_mm"] + number(wire.get("allowance_mm", 0))
            )
        for issue in result["issues"]:
            fail(**issue)
        for key, pos, bore in bores:
            gap = math.inf
            for a, b in zip(route["points"][:-1], route["points"][1:], strict=True):
                delta = [b[i] - a[i] for i in range(3)]
                t = sum((pos[i] - a[i]) * delta[i] for i in range(3)) / max(
                    math.dist(a, b) ** 2, 1e-14
                )
                gap = min(
                    gap,
                    math.dist(
                        pos, [a[i] + max(0, min(t, 1)) * delta[i] for i in range(3)]
                    ),
                )
            if gap + diameter / 2 > bore / 2 + 1e-6:
                fail(
                    "guide_miss",
                    f"Route misses {key} bore. Set its direction and lead_mm or move adjacent controls.",
                    point=pos,
                )
        for sample in samples:
            trial = solve(sample, 0)
            margin = route["length_mm"] - trial["length_mm"]
            route["motion"].append(
                dict(id=sample["id"], margin_mm=margin, issues=trial["issues"])
            )
            if trial["issues"] or margin < -1e-6:
                fail(
                    "motion",
                    f"{sample['id']}: check path and service slack ({margin:.1f} mm margin).",
                )
        path = " via " + " → ".join(map(str, via)) if via else ""
        steps.append(
            dict(
                wire=wid,
                text=f"Connect {start} to {end}{path}. Secure and check continuity.",
            )
        )

    for wid, wire in by_id.items():
        resolve(wid, wire)
    return dict(
        ports=ports,
        features=features,
        obstacles=obstacles,
        routes=routes,
        issues=issues,
        steps=steps,
        unchecked=unchecked,
    )
