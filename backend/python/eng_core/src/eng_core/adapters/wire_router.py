"""Deterministic, dependency-free wire centerlines in millimetres."""

from __future__ import annotations

import heapq
import math
from collections.abc import Sequence
from typing import Any

Point = tuple[float, float, float]
Box = tuple[str, Point, Point]
Issue = dict[str, Any]
_EPS = 1e-8


def _point(v: Sequence[float]) -> Point:
    if len(v) != 3 or not all(math.isfinite(x) for x in v):
        raise ValueError("Provide three finite coordinates per point or direction.")
    return float(v[0]), float(v[1]), float(v[2])


def _offset(a: Point, v: Point, scale: float) -> Point:
    return a[0] + scale * v[0], a[1] + scale * v[1], a[2] + scale * v[2]


def _unit(v: Point) -> Point:
    length = math.hypot(*v)
    if length <= _EPS:
        raise ValueError("Provide a nonzero direction vector.")
    return v[0] / length, v[1] / length, v[2] / length


def _direction(a: Point, b: Point) -> Point:
    return _unit(_offset(b, a, -1))


def _dot(a: Point, b: Point) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _length(path: list[Point]) -> float:
    return math.fsum(math.dist(a, b) for a, b in zip(path, path[1:], strict=False))


def _entry(a: Point, b: Point, box: Box, pad: float) -> Point | None:
    # Clip the entire segment against expanded slabs, not just sampled vertices.
    _, lo, hi = box
    first, last = 0.0, 1.0
    for i in range(3):
        inset = min(_EPS, (hi[i] - lo[i] + 2 * pad) / 4)
        low, high = lo[i] - pad + inset, hi[i] + pad - inset
        delta = b[i] - a[i]
        if delta == 0:
            if not low <= a[i] <= high:
                return None
        else:
            t, u = (low - a[i]) / delta, (high - a[i]) / delta
            first, last = max(first, min(t, u)), min(last, max(t, u))
            if first > last:
                return None
    return _offset(a, _offset(b, a, -1), first)


def _clear(a: Point, b: Point, boxes: list[Box], pad: float) -> bool:
    return all(_entry(a, b, box, pad) is None for box in boxes)


def _search(
    a: Point, b: Point, boxes: list[Box], pad: float, grid: float
) -> list[Point] | None:
    """A* on obstacle face planes snapped outwards; never allocate a dense volume."""
    axes = []
    for i in range(3):
        coords = {a[i], b[i]}
        for _, lo, hi in boxes:
            coords.add(math.floor((lo[i] - pad) / grid) * grid)
            coords.add(math.ceil((hi[i] + pad) / grid) * grid)
        axes.append(sorted(coords))
    start = tuple(axis.index(a[i]) for i, axis in enumerate(axes))
    cost = {start: 0.0}
    parent: dict[tuple[int, ...], tuple[int, ...]] = {}
    queue = [(0.0, 0.0, start, a)]
    # Bound both node count and the cost of obstacle checks in dense scenes.
    for _ in range(min(16000, max(128, 400000 // len(boxes)))):
        if not queue:
            break
        _, neg_g, node, p = heapq.heappop(queue)
        if -neg_g > cost[node]:
            continue
        if p == b:
            path = [b]
            while node != start:
                node = parent[node]
                path.append(_point([axes[j][node[j]] for j in range(3)]))
            # Remove redundant hops with collision-checked line of sight.
            result = [a]
            for i in range(len(path) - 2, 0, -1):
                if not _clear(result[-1], path[i - 1], boxes, pad):
                    result.append(path[i])
                if _clear(path[i], b, boxes, pad):
                    _append(result, path[i])
                    break
            return result + [b]
        for i, axis in enumerate(axes):
            for step in (-1, 1):
                k = node[i] + step
                if not 0 <= k < len(axis):
                    continue
                nxt = (*node[:i], k, *node[i + 1 :])
                g = cost[node] + abs(axis[k] - p[i])
                if g >= cost.get(nxt, math.inf):
                    continue
                q = _point([axes[j][nxt[j]] for j in range(3)])
                if not _clear(p, q, boxes, pad):
                    continue
                cost[nxt], parent[nxt] = g, node
                h = sum(abs(q[j] - b[j]) for j in range(3))
                heapq.heappush(queue, (g + h, -g, nxt, q))
    return None


def _append(path: list[Point], p: Point) -> None:
    if not path or math.dist(path[-1], p) > _EPS:
        path.append(p)


def _fillet(path: list[Point], bend: float, issues: list[Issue]) -> list[Point]:
    """Trim adjacent legs by R tan(turn/2), then sample the tangent circle."""
    result = [path[0]]
    for i, p in enumerate(path[1:-1], 1):
        u, v = _direction(path[i - 1], p), _direction(p, path[i + 1])
        cosine = max(-1.0, min(1.0, _dot(u, v)))
        angle = math.acos(cosine)
        trim = bend * math.tan(angle / 2)
        if angle < 1e-6 or trim < _EPS:
            _append(result, p)
            continue
        if (
            math.pi - angle < 1e-6
            or trim > min(math.dist(result[-1], p), math.dist(p, path[i + 1])) + _EPS
        ):
            issues.append(
                {
                    "code": "bend_radius",
                    "point": p,
                    "message": f"Not enough straight run for a {bend:g} mm bend. Move waypoints farther apart or avoid reversing direction.",
                }
            )
            _append(result, p)
            continue
        normal = _unit(_offset(v, u, -cosine))
        entry = _offset(p, u, -trim)
        _append(result, entry)
        count = max(2, math.ceil(angle / math.radians(5)))
        for j in range(1, count):
            t = angle * j / count
            _append(
                result,
                _offset(
                    _offset(entry, u, bend * math.sin(t)),
                    normal,
                    bend * (1 - math.cos(t)),
                ),
            )
        _append(result, _offset(p, v, trim))
    _append(result, path[-1])
    result[-1] = path[-1]  # Preserve exact terminal when a bend ends on it.
    return result


def _bad_bend(path: list[Point], bend: float) -> Point | None:
    # Circumradius of successive samples; reject exact foldbacks separately.
    for i, p in enumerate(path[1:-1], 1):
        a, b = path[i - 1], path[i + 1]
        c = _dot(_direction(a, p), _direction(p, b))
        if c < -1 + 1e-10 or math.dist(a, b) + _EPS < 2 * bend * math.sqrt(
            max(0.0, 1 - c * c)
        ):
            return p
    return None


def _slacken(
    path: list[Point], extra: float, boxes: list[Box], pad: float, bend: float
) -> list[Point] | None:
    # Bow a straight span in a free normal direction. Two flat ends preserve
    # connector tangents. Solve for the *sampled* length, not a cut-list markup.
    spans = sorted(range(len(path) - 1), key=lambda i: -math.dist(path[i], path[i + 1]))
    for i in spans[:12]:
        a, b = path[i : i + 2]
        length = math.dist(a, b)
        u = _direction(a, b)
        n = 48
        step = length / (n + 2)
        if step <= _EPS:
            continue
        heights = [0.0, *(math.sin(math.pi * j / n) ** 2 for j in range(n + 1)), 0.0]
        low, high = 0.0, length + extra
        for _ in range(40):
            amp = (low + high) / 2
            if (
                sum(
                    math.hypot(step, amp * (heights[j + 1] - heights[j]))
                    for j in range(n + 2)
                )
                < length + extra
            ):
                low = amp
            else:
                high = amp
        for axis in ((0.0, 0.0, -1.0), (0.0, 1.0, 0.0), (1.0, 0.0, 0.0)):
            normal = _offset(axis, u, -_dot(axis, u))
            if math.hypot(*normal) < 1e-6:
                continue
            for sign in (1, -1):
                v = _unit(normal)
                bow = [
                    _offset(_offset(a, u, j * step), v, sign * high * heights[j])
                    for j in range(1, n + 2)
                ]
                candidate = path[: i + 1] + bow + path[i + 1 :]
                if _bad_bend(candidate, bend) is None and all(
                    _clear(x, y, boxes, pad)
                    for x, y in zip([a, *bow], [*bow, b], strict=True)
                ):
                    return candidate
    return None


def route_wire(
    start: Sequence[float],
    end: Sequence[float],
    via: Sequence[Sequence[float]],
    obstacles: Sequence[dict[str, Any]],
    *,
    radius: float,
    bend: float,
    clearance: float,
    mode: str,
    slack_pct: float,
    grid: float,
    start_direction: Sequence[float] | None = None,
    end_direction: Sequence[float] | None = None,
) -> dict[str, Any]:
    """Route through ordered control points; both terminal vectors point outward.

    Auto/guided may detour between controls. Explicit skips obstacle search.
    Controls are filleted, not hard interpolation constraints. Any issues make
    the returned preview unsuitable for release. Boxes use conservative axial
    expansion by jacket radius plus required free space.
    """
    issues: list[Issue] = []
    try:
        if mode not in ("auto", "guided", "explicit"):
            raise ValueError("Choose auto, guided or explicit routing.")
        if (
            not all(
                math.isfinite(x) and x >= 0
                for x in (radius, bend, clearance, slack_pct, grid)
            )
            or grid <= _EPS
        ):
            raise ValueError(
                "Use finite nonnegative wire dimensions and slack, and a positive grid."
            )
        controls = [_point(start), *map(_point, via), _point(end)]
        boxes = [(str(o["id"]), _point(o["min"]), _point(o["max"])) for o in obstacles]
        for name, lo, hi in boxes:
            if any(lo[i] > hi[i] for i in range(3)):
                raise ValueError(f"Correct inverted bounds for obstacle {name}.")
        leads = [
            None if d is None else _unit(_point(d))
            for d in (start_direction, end_direction)
        ]
    except (KeyError, TypeError, ValueError, OverflowError) as exc:
        return {
            "points": [],
            "length_mm": 0.0,
            "issues": [{"code": "invalid_input", "message": str(exc)}],
        }
    pad = radius + clearance
    anchors: list[Point] = []
    for p in controls:
        _append(anchors, p)
    if len(anchors) < 2:
        return {
            "points": [list(anchors[0])],
            "length_mm": 0.0,
            "issues": [
                {
                    "code": "zero_length",
                    "message": "Separate the wire terminals or add a waypoint.",
                }
            ],
        }
    for index, neighbor, lead in ((0, 1, leads[0]), (-1, -2, leads[1])):
        if lead is not None:
            p = anchors[index]
            reach = min(
                max(2 * bend, 2 * radius, grid), math.dist(p, anchors[neighbor]) / 3
            )
            if reach > _EPS:
                anchors.insert(1 if index == 0 else -1, _offset(p, lead, reach))
    path = [anchors[0]]
    for i, b in enumerate(anchors[1:]):
        a = anchors[i]
        stub = (i == 0 and leads[0] is not None) or (
            i == len(anchors) - 2 and leads[1] is not None
        )
        if mode != "explicit" and not stub and not _clear(a, b, boxes, pad):
            # Reserve extra room for corner trimming; retry at physical clearance
            # when a terminal or narrow passage makes the preferred margin infeasible.
            detour = None
            for margin in (pad + bend, pad):
                if _clear(a, a, boxes, margin) and _clear(b, b, boxes, margin):
                    detour = _search(a, b, boxes, margin, grid)
                    if detour:
                        break
            if detour:
                path.extend(detour[1:-1])
            else:
                issues.append(
                    {
                        "code": "no_path",
                        "point": a,
                        "message": f"No route found to {b} within search limits. Check keepouts, grid and waypoint positions.",
                    }
                )
        _append(path, b)
    path = _fillet(path, bend, issues)
    if slack_pct and not issues:
        bowed = _slacken(path, _length(path) * slack_pct / 100, boxes, pad, bend)
        if bowed is None:
            issues.append(
                {
                    "code": "slack",
                    "message": f"Could not place {slack_pct:g}% slack. Provide a longer free span or reduce slack.",
                }
            )
        else:
            path = bowed
    for box in boxes:
        for a, b in zip(path, path[1:], strict=False):
            hit = _entry(a, b, box, pad)
            if hit is not None:
                issues.append(
                    {
                        "code": "clearance",
                        "point": hit,
                        "message": f"Wire enters {box[0]} keepout. Move the centerline at least {pad:g} mm away from the obstacle.",
                    }
                )
                break
    bad = _bad_bend(path, bend)
    if bad is not None and not any(issue["code"] == "bend_radius" for issue in issues):
        issues.append(
            {
                "code": "bend_radius",
                "point": bad,
                "message": f"Increase spacing to maintain a {bend:g} mm minimum bend radius without foldbacks.",
            }
        )
    for index, neighbor, lead in ((0, 1, leads[0]), (-1, -2, leads[1])):
        if lead is not None and _dot(
            lead, _direction(path[index], path[neighbor])
        ) < math.cos(math.radians(2.51)):
            issues.append(
                {
                    "code": "direction",
                    "point": path[index],
                    "message": "Leave more straight run in the outward terminal direction.",
                }
            )
    for issue in issues:
        if "point" in issue:
            issue["point"] = list(issue["point"])
    return {
        "points": [list(p) for p in path],
        "length_mm": _length(path),
        "issues": issues,
    }
