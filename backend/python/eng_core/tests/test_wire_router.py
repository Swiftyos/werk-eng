"""Centerline contract and geometric regressions for wire routing."""

import math
from itertools import pairwise
from typing import Any

import pytest
from eng_core.adapters.wire_router import route_wire


def _route(**changes: Any) -> dict[str, Any]:
    args: dict[str, Any] = dict(
        start=[0, 0, 0],
        end=[100, 0, 0],
        via=[],
        obstacles=[],
        radius=1.0,
        bend=5.0,
        clearance=1.0,
        mode="auto",
        slack_pct=0.0,
        grid=2.0,
    )
    args.update(changes)
    result = route_wire(**args)
    points = result["points"]
    if points:
        assert points[0] == args["start"] and points[-1] == args["end"]
        assert all(math.dist(a, b) > 0 for a, b in pairwise(points))
        assert result["length_mm"] == pytest.approx(
            sum(math.dist(a, b) for a, b in pairwise(points))
        )
    return result


def test_direct_and_duplicate_controls() -> None:
    assert _route(via=[[0, 0, 0], [100, 0, 0]]) == {
        "points": [[0, 0, 0], [100, 0, 0]],
        "length_mm": 100.0,
        "issues": [],
    }


def test_detour_uses_vertical_clearance_and_is_deterministic() -> None:
    wall = {"id": "wall", "min": [40, -1000, -5], "max": [60, 1000, 5]}
    route = _route(obstacles=[wall])
    assert route == _route(obstacles=[wall])
    assert not route["issues"]
    assert 100 < route["length_mm"] < 120
    # Both ends of every segment overlapping the middle of the wall must be above or below it.
    for a, b in pairwise(route["points"]):
        if a[0] <= 60 and b[0] >= 40:
            assert min(a[2], b[2]) >= 7 or max(a[2], b[2]) <= -7


def test_sealed_box_has_no_escape_between_samples() -> None:
    walls = []
    for axis in range(3):
        for side in (-10, 10):
            lo, hi = [-11] * 3, [11] * 3
            lo[axis], hi[axis] = side - 1, side + 1
            walls.append({"id": f"wall-{axis}-{side}", "min": lo, "max": hi})
    route = _route(obstacles=walls, grid=20, bend=2)
    assert {issue["code"] for issue in route["issues"]} == {"no_path", "clearance"}


def test_two_bends_cannot_use_the_same_straight_run() -> None:
    route = _route(via=[[30, 0, 0], [30, 7, 0]], end=[60, 7, 0], bend=5)
    assert "bend_radius" in {issue["code"] for issue in route["issues"]}


def test_explicit_checks_entire_segment_and_jacket() -> None:
    tab = {"id": "tab", "min": [50, 1.9, -1], "max": [50.01, 3, 1]}
    result = _route(mode="explicit", obstacles=[tab])
    assert len(result["points"]) == 2
    (issue,) = result["issues"]
    assert issue["code"] == "clearance" and "tab" in issue["message"]
    assert issue["point"] == pytest.approx([48, 0, 0])
    assert not _route(mode="explicit", obstacles=[tab], clearance=0.5)["issues"]


def test_guided_quarter_circle_tangent_and_radius() -> None:
    result = _route(mode="guided", via=[[20, 0, 0]], end=[20, 20, 0])
    assert not result["issues"]
    arc = result["points"][1:-1]
    assert len(arc) > 3
    assert arc[0] == pytest.approx([15, 0, 0])
    assert arc[-1] == pytest.approx([20, 5, 0])
    for p in arc:
        assert math.dist(p, [15, 5, 0]) == pytest.approx(5)
    assert result["length_mm"] == pytest.approx(30 + 5 * math.pi / 2, abs=0.005)


def test_final_check_catches_fillet_cutting_into_obstacle() -> None:
    tab = {"id": "inside corner", "min": [16, 2.5, -1], "max": [17.5, 4, 1]}
    result = _route(mode="explicit", via=[[20, 0, 0]], end=[20, 20, 0], obstacles=[tab])
    assert "clearance" in {i["code"] for i in result["issues"]}


def test_slack_is_physical_and_avoids_blocked_side() -> None:
    floor = {"id": "floor", "min": [-1, -100, -50], "max": [101, 100, -3]}
    result = _route(slack_pct=10, obstacles=[floor])
    assert not result["issues"]
    assert result["length_mm"] == pytest.approx(110)
    assert max(p[2] for p in result["points"]) > 5
    assert min(p[2] for p in result["points"]) >= -1


def test_both_terminal_vectors_point_out() -> None:
    result = _route(start_direction=[0, 2, 0], end_direction=[0, 3, 0], slack_pct=4)
    assert not result["issues"]
    points = result["points"]
    assert points[1][0] == 0 and points[-2][0] == 100
    assert points[1][1] > 0 and points[-2][1] > 0


@pytest.mark.parametrize(
    ("changes", "code"),
    [
        ({"end": [0, 0, 0]}, "zero_length"),
        ({"grid": 0}, "invalid_input"),
        ({"bend": math.nan}, "invalid_input"),
        ({"start_direction": [0, 0, 0]}, "invalid_input"),
        ({"via": [[0, 1, 0]]}, "bend_radius"),
        ({"via": [[110, 0, 0]]}, "bend_radius"),
        ({"end": [1, 0, 0], "slack_pct": 20}, "slack"),
        (
            {"obstacles": [{"id": "blocked", "min": [-5, -5, -5], "max": [5, 5, 5]}]},
            "no_path",
        ),
    ],
)
def test_failures_are_reported(changes: dict[str, Any], code: str) -> None:
    assert any(
        issue["code"] == code and issue["message"]
        for issue in _route(**changes)["issues"]
    )
