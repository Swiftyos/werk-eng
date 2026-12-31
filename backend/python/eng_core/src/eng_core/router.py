"""Obstacle-aware PCB autorouter (A* grid + copper pours) and multi-view preview renderer."""

from __future__ import annotations

import heapq
import math
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .adapters.runtime import safe_project_path
from .eda import (
    _board_outline_from_root,
    _children,
    _det_uuid,
    _first_child,
    _parse_at,
    _props_map,
    format_sexpr,
    inspect_pcb,
    parse_sexpr,
)
from .eda_3d_check import check_pcb_3d_sanity
from .project_files import write_project_file
from .spine import sha256_bytes


def _astar_route(
    start: tuple[int, int],
    goal: tuple[int, int],
    blocked: set[tuple[int, int]],
    min_gx: int,
    max_gx: int,
    min_gy: int,
    max_gy: int,
    max_nodes: int = 8000,
) -> list[tuple[int, int]] | None:
    if start == goal:
        return [start]
    open_heap: list[tuple[float, int, tuple[int, int]]] = []
    heapq.heappush(open_heap, (0.0, 0, start))
    came_from: dict[tuple[int, int], tuple[int, int]] = {}
    g_score: dict[tuple[int, int], float] = {start: 0.0}
    counter = 0
    dirs = [(1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0)]

    while open_heap and counter < max_nodes:
        _, _, cur = heapq.heappop(open_heap)
        if cur == goal:
            path = [cur]
            while cur in came_from:
                cur = came_from[cur]
                path.append(cur)
            path.reverse()
            return path
        cx, cy = cur
        base_g = g_score[cur]
        for dx, dy, cost in dirs:
            nx, ny = cx + dx, cy + dy
            if nx < min_gx or nx > max_gx or ny < min_gy or ny > max_gy:
                continue
            nxt = (nx, ny)
            if nxt != goal and nxt in blocked:
                continue
            cand_g = base_g + cost
            if cand_g < g_score.get(nxt, 1e18):
                g_score[nxt] = cand_g
                came_from[nxt] = cur
                h = abs(goal[0] - nx) + abs(goal[1] - ny)
                counter += 1
                heapq.heappush(open_heap, (cand_g + h, counter, nxt))
    return None


def _simplify_grid_path(pts: list[tuple[float, float]]) -> list[tuple[float, float]]:
    if len(pts) <= 2:
        return pts
    out = [pts[0]]
    for i in range(1, len(pts) - 1):
        x0, y0 = out[-1]
        x1, y1 = pts[i]
        x2, y2 = pts[i + 1]
        # Skip collinear intermediate points
        if abs((x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1)) < 1e-6:
            continue
        out.append(pts[i])
    out.append(pts[-1])
    return out


def route_pcb(
    project_dir: str | Path,
    pcb_path: str,
    *,
    add_pours: bool = True,
    grid_mm: float = 0.5,
) -> dict[str, Any]:
    """Obstacle-aware multi-layer autorouter + optional In1.Cu GND copper pour."""
    root_dir = Path(project_dir).resolve()
    target = safe_project_path(root_dir, pcb_path)
    if not target.is_file():
        raise FileNotFoundError(f"KiCad PCB not found: {pcb_path}")

    trees = parse_sexpr(target.read_text(encoding="utf-8"))
    root = next((t for t in trees if isinstance(t, list) and t and t[0] == "kicad_pcb"), None)
    if root is None:
        raise ValueError(f"Not a valid KiCad PCB file: {pcb_path}")

    # Strip previous segments, vias, and auto-generated copper pour zones (preserve keepouts!)
    kept: list[Any] = [root[0]]
    for child in root[1:]:
        if isinstance(child, list) and child:
            if child[0] in ("segment", "via"):
                continue
            if child[0] == "zone" and _first_child(child, "keepout") is None:
                continue
        kept.append(child)
    root[:] = kept

    ox, oy, bw, bh = _board_outline_from_root(root)
    layers_node = _first_child(root, "layers")
    copper_layers: list[str] = []
    if layers_node:
        for entry in layers_node[1:]:
            if isinstance(entry, list) and len(entry) >= 3 and str(entry[2]) in ("signal", "power", "mixed"):
                copper_layers.append(str(entry[1]))
    has_4_layers = "In1.Cu" in copper_layers and "In2.Cu" in copper_layers

    # Collect net IDs and world pad locations
    net_ids: dict[str, int] = {}
    for net in _children(root, "net"):
        if len(net) >= 3 and str(net[2]):
            net_ids[str(net[2])] = int(net[1])

    all_pads: list[dict[str, Any]] = []
    net_pads: dict[str, list[dict[str, Any]]] = {}
    for fp in _children(root, "footprint"):
        fx, fy, frot = _parse_at(fp)
        rad = math.radians(frot)
        c, s = math.cos(rad), math.sin(rad)
        for p in _children(fp, "pad"):
            lx, ly, _ = _parse_at(p)
            sz = _first_child(p, "size")
            sx = float(sz[1]) if sz and len(sz) >= 3 else 0.9
            sy = float(sz[2]) if sz and len(sz) >= 3 else 0.9
            thru = str(p[2]) in ("thru_hole", "np_thru_hole") if len(p) >= 3 else False
            net_node = _first_child(p, "net")
            net_name = str(net_node[2]) if net_node and len(net_node) >= 3 else ""
            wx = round(fx + lx * c + ly * s, 4)
            wy = round(fy - lx * s + ly * c, 4)
            rec = {"x": wx, "y": wy, "sx": sx, "sy": sy, "thru": thru, "net": net_name}
            all_pads.append(rec)
            if net_name:
                net_pads.setdefault(net_name, []).append(rec)

    # Collect keepout rectangles per layer
    keepout_rects: list[tuple[set[str], float, float, float, float]] = []
    for z in _children(root, "zone"):
        if _first_child(z, "keepout") is None:
            continue
        lyrs_n = _first_child(z, "layers") or _first_child(z, "layer")
        z_lyrs = {str(x) for x in lyrs_n[1:]} if lyrs_n else {"F.Cu"}
        poly = _first_child(z, "polygon")
        pts = _first_child(poly, "pts") if poly else None
        if pts:
            kxs = [float(xy[1]) for xy in _children(pts, "xy") if len(xy) >= 3]
            kys = [float(xy[2]) for xy in _children(pts, "xy") if len(xy) >= 3]
            if kxs and kys:
                keepout_rects.append((z_lyrs, min(kxs), max(kxs), min(kys), max(kys)))

    def to_grid(x: float, y: float) -> tuple[int, int]:
        return (int(round((x - ox) / grid_mm)), int(round((y - oy) / grid_mm)))

    def from_grid(gx: int, gy: int) -> tuple[float, float]:
        return (round(ox + gx * grid_mm, 4), round(oy + gy * grid_mm, 4))

    min_gx, max_gx = 1, max(2, int(math.floor(bw / grid_mm)) - 1)
    min_gy, max_gy = 1, max(2, int(math.floor(bh / grid_mm)) - 1)

    routed_cells_by_layer: dict[str, set[tuple[int, int]]] = {}
    segment_count = 0
    via_count = 0
    routed_nets: list[str] = []

    for net_name, pads in sorted(net_pads.items()):
        if len(pads) < 2:
            continue
        nid = net_ids.get(net_name, 0)
        nu = net_name.upper()
        is_gnd = nu == "GND"
        is_pwr = any(nu.startswith(p) for p in ("5V", "3V3", "12V", "VCC", "VBAT", "VDD"))
        is_rf = not is_pwr and not is_gnd and (nu.startswith("RF") or nu.startswith("LNA"))
        trace_w = "0.35" if is_rf else ("0.45" if (is_pwr or is_gnd) else "0.25")
        if is_rf:
            layer_n = "F.Cu"
        elif is_gnd and has_4_layers:
            layer_n = "In1.Cu"
        elif is_pwr and has_4_layers:
            layer_n = "In2.Cu"
        else:
            layer_n = "B.Cu"

        # Build obstacle set for this layer & net
        blocked = set(routed_cells_by_layer.setdefault(layer_n, set()))
        for p in all_pads:
            if p["net"] == net_name:
                continue
            if not p["thru"] and layer_n != "F.Cu":
                continue
            rx = int(math.ceil((p["sx"] / 2 + 0.55) / grid_mm))
            ry = int(math.ceil((p["sy"] / 2 + 0.55) / grid_mm))
            pgx, pgy = to_grid(p["x"], p["y"])
            for ix in range(pgx - rx, pgx + rx + 1):
                for iy in range(pgy - ry, pgy + ry + 1):
                    blocked.add((ix, iy))
        for z_lyrs, kx0, kx1, ky0, ky1 in keepout_rects:
            if layer_n in z_lyrs:
                g0x, g0y = to_grid(kx0 - 0.3, ky0 - 0.3)
                g1x, g1y = to_grid(kx1 + 0.3, ky1 + 0.3)
                for ix in range(g0x, g1x + 1):
                    for iy in range(g0y, g1y + 1):
                        blocked.add((ix, iy))

        # Drop via-in-pad for SMD pads routed on inner/bottom layer
        for p_i, p in enumerate(pads):
            if layer_n != "F.Cu" and not p["thru"]:
                root.append(
                    [
                        "via",
                        ["at", f"{p['x']:g}", f"{p['y']:g}"],
                        ["size", "0.6"],
                        ["drill", "0.3"],
                        ["layers", "F.Cu", "B.Cu"],
                        ["net", str(nid)],
                        ["uuid", _det_uuid(f"rvia:{net_name}:{p_i}:{p['x']}:{p['y']}")],
                    ]
                )
                via_count += 1

        # Nearest-neighbor MST chain + A* grid routing
        remaining = list(pads)
        ordered = [remaining.pop(0)]
        while remaining:
            last = ordered[-1]
            nxt_i = min(
                range(len(remaining)),
                key=lambda k: (remaining[k]["x"] - last["x"]) ** 2 + (remaining[k]["y"] - last["y"]) ** 2,
            )
            ordered.append(remaining.pop(nxt_i))

        for seg_i in range(len(ordered) - 1):
            p1, p2 = ordered[seg_i], ordered[seg_i + 1]
            if abs(p1["x"] - p2["x"]) < 1e-4 and abs(p1["y"] - p2["y"]) < 1e-4:
                continue
            g1 = to_grid(p1["x"], p1["y"])
            g2 = to_grid(p2["x"], p2["y"])
            grid_path = _astar_route(g1, g2, blocked, min_gx, max_gx, min_gy, max_gy)
            if grid_path and len(grid_path) >= 2:
                world_pts = [(p1["x"], p1["y"])] + [from_grid(gx, gy) for gx, gy in grid_path[1:-1]] + [(p2["x"], p2["y"])]
                world_pts = _simplify_grid_path(world_pts)
                for gx, gy in grid_path:
                    routed_cells_by_layer[layer_n].add((gx, gy))
            else:
                ym = round((p1["y"] + p2["y"]) / 2.0, 4)
                world_pts = [(p1["x"], p1["y"]), (p1["x"], ym), (p2["x"], ym), (p2["x"], p2["y"])]

            for k in range(len(world_pts) - 1):
                sx, sy = world_pts[k]
                ex, ey = world_pts[k + 1]
                if abs(sx - ex) < 1e-4 and abs(sy - ey) < 1e-4:
                    continue
                root.append(
                    [
                        "segment",
                        ["start", f"{sx:g}", f"{sy:g}"],
                        ["end", f"{ex:g}", f"{ey:g}"],
                        ["width", trace_w],
                        ["layer", layer_n],
                        ["net", str(nid)],
                        ["uuid", _det_uuid(f"rseg:{net_name}:{seg_i}:{k}:{sx}:{sy}:{ex}:{ey}")],
                    ]
                )
                segment_count += 1
        routed_nets.append(net_name)

    pour_layers: list[str] = []
    if add_pours and has_4_layers and "GND" in net_ids:
        gnd_id = net_ids["GND"]
        margin = 0.6
        p_pts = [
            (ox + margin, oy + margin),
            (ox + bw - margin, oy + margin),
            (ox + bw - margin, oy + bh - margin),
            (ox + margin, oy + bh - margin),
        ]
        root.append(
            [
                "zone",
                ["net", str(gnd_id)],
                ["net_name", "GND"],
                ["layer", "In1.Cu"],
                ["uuid", _det_uuid(f"pour:In1.Cu:GND:{bw}:{bh}")],
                ["hatch", "edge", "0.5"],
                ["connect_pads", ["clearance", "0.3"]],
                ["min_thickness", "0.25"],
                ["fill", ["thermal_gap", "0.3"], ["thermal_bridge_width", "0.4"]],
                ["polygon", ["pts", *[["xy", f"{px:g}", f"{py:g}"] for px, py in p_pts]]],
            ]
        )
        pour_layers.append("In1.Cu")

    rel_pcb = target.relative_to(root_dir).as_posix()
    cur_sha = sha256_bytes(target.read_bytes())
    write_meta = write_project_file(root_dir, rel_pcb, format_sexpr(root) + "\n", expected_sha256=cur_sha)

    return {
        "pcb": rel_pcb,
        "sha256": write_meta["sha256"],
        "routed_nets": routed_nets,
        "segment_count": segment_count,
        "via_count": via_count,
        "pour_layers": pour_layers,
        "sanity_3d": check_pcb_3d_sanity(root_dir, rel_pcb),
        "summary": inspect_pcb(target),
    }


def render_pcb_preview(
    project_dir: str | Path,
    pcb_path: str,
    *,
    output_dir: str = "runs/eda-preview",
) -> dict[str, Any]:
    """Render top-assembly, bottom-assembly, and copper-stack SVG/PNG previews via kicad-cli."""
    root_dir = Path(project_dir).resolve()
    target = safe_project_path(root_dir, pcb_path)
    if not target.is_file():
        raise FileNotFoundError(f"KiCad PCB not found: {pcb_path}")

    kicad_cli = shutil.which("kicad-cli")
    if not kicad_cli:
        raise RuntimeError("kicad-cli is not installed on PATH")

    out_abs = safe_project_path(root_dir, output_dir)
    out_abs.mkdir(parents=True, exist_ok=True)
    views = (
        ("top-assembly", "F.Cu,F.SilkS,F.Fab,Edge.Cuts"),
        ("bottom-assembly", "B.Cu,B.SilkS,B.Fab,Edge.Cuts"),
        ("copper-stack", "F.Cu,In1.Cu,In2.Cu,B.Cu,Edge.Cuts"),
    )
    rendered: list[dict[str, str]] = []
    rsvg = shutil.which("rsvg-convert")
    for name, layers in views:
        svg_file = out_abs / f"{name}.svg"
        proc = subprocess.run(
            [kicad_cli, "pcb", "export", "svg", "--layers", layers, "--output", str(svg_file), str(target)],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        if proc.returncode != 0 or not svg_file.is_file():
            raise RuntimeError(f"kicad-cli svg export failed for {name}: {proc.stderr.strip()}")
        entry: dict[str, str] = {
            "view": name,
            "svg_path": svg_file.relative_to(root_dir).as_posix(),
        }
        if rsvg:
            png_file = out_abs / f"{name}.png"
            p_png = subprocess.run(
                [rsvg, "-w", "1200", "-o", str(png_file), str(svg_file)],
                capture_output=True,
                timeout=30,
                check=False,
            )
            if p_png.returncode == 0 and png_file.is_file():
                entry["png_path"] = png_file.relative_to(root_dir).as_posix()
        rendered.append(entry)

    return {
        "pcb": target.relative_to(root_dir).as_posix(),
        "previews": rendered,
        "sanity_3d": check_pcb_3d_sanity(root_dir, target.relative_to(root_dir).as_posix()),
    }
