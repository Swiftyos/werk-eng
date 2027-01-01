"""Workshop worksheets for solved harnesses. No CAD, renderer or CLI dependencies."""

from __future__ import annotations

import csv
import math
from collections import Counter
from html import escape
from pathlib import Path
from typing import Any


def _drawing(routes: list[dict[str, Any]]) -> str:
    """Develop each wire on a common scale; tick marks locate its 3D waypoints."""
    longest = max((r.get("cut_mm") or 0 for r in routes), default=0) or 1
    scale = 900 / longest
    width = 1000
    y = 40
    body = [
        '<text x="30" y="27" font-weight="bold">Developed harness · mm | ticks: route vertices | dashed: cut allowance | do not scale</text>'
    ]
    for route in routes:
        points = route.get("points") or []
        length = route.get("length_mm") or 0
        cut = route.get("cut_mm") or 0
        title = (
            f"{route['id']}   {route['from']} → {route['to']}   {route.get('net', '')}   "
            f"route {length:g} mm / cut {cut:g} mm"
        )
        if route.get("issues") or not cut:
            title = "HOLD · " + title
        width = max(width, 60 + len(title) * 10)
        y += 26
        body.append(f'<text x="30" y="{y}">{escape(title)}</text>')
        y += 22
        end = 30 + scale * length
        body.append(f'<path stroke="#257588" stroke-width="5" d="M30 {y} H{end}"/>')
        body.append(
            f'<path stroke="#915616" stroke-width="3" stroke-dasharray="5 3" d="M{end} {y} H{30 + scale * cut}"/>'
        )
        along = 0.0
        for i, point in enumerate(points):
            if i:
                along += math.dist(points[i - 1], point)
            body.append(
                f'<path stroke="#172739" d="M{30 + scale * along} {y - 7} v14"/>'
            )
        for i, point in enumerate(points):
            xyz = ", ".join(f"{v:g}" for v in point)
            segment = f"+{math.dist(points[i - 1], point):.2f} mm" if i else "start"
            y += 24
            body.append(f'<text x="40" y="{y}">P{i} · XYZ ({xyz}) · {segment}</text>')
        y += 16
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {y + 12}" '
        'font-family="monospace" font-size="15" fill="#172739">'
        '<rect width="100%" height="100%" fill="white"/>\n'
        + "\n".join(body)
        + "\n</svg>\n"
    )


def export_wiring(
    document: dict[str, Any], physical: dict[str, Any], directory: Path
) -> list[Path]:
    """Write seven deterministic draft artifacts; never mutate or re-solve caller data."""
    directory.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []

    def sheet(name: str, header: str, rows: list[tuple[Any, ...]]) -> None:
        path = directory / f"{name}.csv"
        with path.open("w", encoding="utf-8", newline="") as stream:
            writer = csv.writer(stream)
            writer.writerow(header.split())
            writer.writerows(rows)
        paths.append(path)

    wires = {
        str(w.get("id") or f"W{i}"): w
        for i, w in enumerate(document.get("wires") or [], 1)
        if isinstance(w, dict)
    }
    connectors = {
        str(cid): c if isinstance(c, dict) else {}
        for cid, c in (document.get("connectors") or {}).items()
    }
    cuts, ends, labels, checks = [], [], [], []
    bom: Counter[tuple[str, str, str]] = Counter()
    routes = physical["routes"]
    for cid, c in connectors.items():
        part = c.get("mpn") or c.get("type") or c.get("family") or f"TBD ({cid})"
        bom["connector", str(part), "ea"] += 1
    features = (document.get("physical") or {}).get("features") or {}
    if isinstance(features, dict):
        for feature in features.values():
            if isinstance(feature, dict) and feature.get("type") == "clip":
                bom["clip", str(feature.get("mpn") or "TBD"), "ea"] += 1
    for r in routes:
        wid = str(r["id"])
        wire = wires.get(wid, {})
        net = r.get("net") or wire.get("label") or ""
        awg, color = r.get("awg", ""), r.get("color", "")
        cut = r.get("cut_mm")
        cuts.append(
            (
                wid,
                net,
                r["from"],
                r["to"],
                awg,
                color,
                r.get("diameter_mm"),
                r.get("bundle"),
                r.get("length_mm"),
                cut,
                wire.get("tolerance"),
                "; ".join(i["code"] for i in r.get("issues", [])),
            )
        )
        if cut and cut > 0:
            part = (
                wire.get("mpn")
                or f"{awg} AWG {color} OD {r.get('diameter_mm', '?')} mm"
            )
            bom["wire", str(part), "mm"] += cut
        for side, other in (("from", "to"), ("to", "from")):
            endpoint = r[side]
            conn = connectors.get(endpoint.partition(".")[0], {})
            terminal = wire.get("terminal") or conn.get("terminal") or "TBD"
            tool = wire.get("tool") or conn.get("tool") or "TBD"
            strip = wire.get("strip_mm", conn.get("strip_mm", ""))
            ends.append((wid, side, endpoint, net, awg, terminal, tool, strip))
            labels.append((wid, endpoint, f"{wid} {net} | {endpoint} → {r[other]}"))
            bom["terminal", str(terminal), "ea"] += 1
        checks.append((wid, net, r["from"], r["to"], "closed", "", "", ""))

    sheet(
        "cut-list",
        "wire net from to awg color diameter_mm bundle length_mm cut_mm tolerance issues",
        cuts,
    )
    sheet("terminations", "wire end endpoint net awg terminal tool strip_mm", ends)
    sheet(
        "harness-bom",
        "category part unit quantity",
        [(*key, round(qty, 6)) for key, qty in bom.items()],
    )
    sheet("labels", "wire endpoint text", labels)
    sheet(
        "continuity", "wire net from to expected measured_ohm result inspector", checks
    )
    drawing = directory / "harness-drawing.svg"
    drawing.write_text(_drawing(routes), encoding="utf-8")
    paths.append(drawing)

    plan = [
        "# Harness installation · draft",
        "",
        "Isolate power. Resolve findings, verify terminal/tool data and check the electrical report before cutting.",
        "",
    ]
    for issue in physical["issues"]:
        plan.append(
            f"- HOLD {issue.get('wire', '')} [{issue['code']}]: {issue['message']}"
        )
    for check in physical.get("unchecked", []):
        plan.append(f"- Unverified: {check}")
    plan.extend(["", "## Route sequence", ""])
    for n, step in enumerate(physical["steps"], 1):
        plan.append(f"{n}. {step['wire']}: {step['text']}")
    plan.extend(
        [
            "",
            "Check retention, bend clearance and strain relief. With both ends disconnected, record continuity and check isolation between distinct nets before energizing.",
            "",
        ]
    )
    installation = directory / "installation.md"
    installation.write_text("\n".join(plan), encoding="utf-8")
    paths.append(installation)
    return paths
