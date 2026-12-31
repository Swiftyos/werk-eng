"""Reusable parametric CAD helpers for 3D-printable hardware in SolidCraft.

Pre-bound as ``helpers`` inside ``engbench_cad_run_python`` and warm sessions.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any, Literal

import numpy as np

FitClass = Literal["print", "close", "standard"]

# Nominal metric hole diameters (mm): clearance and 3D-print self-tap / heat-set
METRIC_CLEARANCE_DIAMETER: dict[str, dict[FitClass, float]] = {
    "M2": {"close": 2.2, "standard": 2.4, "print": 2.35},
    "M2.5": {"close": 2.7, "standard": 2.9, "print": 2.85},
    "M3": {"close": 3.2, "standard": 3.4, "print": 3.4},
    "M4": {"close": 4.3, "standard": 4.5, "print": 4.4},
    "M5": {"close": 5.3, "standard": 5.5, "print": 5.4},
    "M6": {"close": 6.4, "standard": 6.6, "print": 6.5},
    "M8": {"close": 8.4, "standard": 9.0, "print": 8.5},
}

METRIC_TAP_DIAMETER: dict[str, dict[FitClass, float]] = {
    "M2": {"close": 1.6, "standard": 1.7, "print": 1.85},
    "M2.5": {"close": 2.05, "standard": 2.15, "print": 2.3},
    "M3": {"close": 2.5, "standard": 2.6, "print": 2.85},
    "M4": {"close": 3.3, "standard": 3.4, "print": 3.7},
    "M5": {"close": 4.2, "standard": 4.3, "print": 4.6},
    "M6": {"close": 5.0, "standard": 5.2, "print": 5.5},
    "M8": {"close": 6.8, "standard": 7.0, "print": 7.4},
}


def clearance_radius(size: str, fit: FitClass = "print") -> float:
    """Return clearance hole radius (mm) for a metric fastener size."""
    table = METRIC_CLEARANCE_DIAMETER.get(size.upper())
    if table is None:
        raise ValueError(f"Unsupported metric fastener size: {size!r}")
    return table[fit] / 2.0


def tap_radius(size: str, fit: FitClass = "print") -> float:
    """Return self-tapping / pilot hole radius (mm) for a metric fastener size."""
    table = METRIC_TAP_DIAMETER.get(size.upper())
    if table is None:
        raise ValueError(f"Unsupported metric fastener size: {size!r}")
    return table[fit] / 2.0


def bolt_circle_points(
    center: Sequence[float],
    diameter: float,
    count: int,
    *,
    start_angle_deg: float = 0.0,
) -> list[tuple[float, float]]:
    """Return ``count`` evenly spaced (x, y) points on a bolt circle."""
    if count < 1:
        raise ValueError("bolt_circle_points count must be >= 1")
    cx, cy = float(center[0]), float(center[1])
    radius = float(diameter) / 2.0
    pts: list[tuple[float, float]] = []
    for i in range(count):
        ang = math.radians(start_angle_deg + i * (360.0 / count))
        pts.append((cx + radius * math.cos(ang), cy + radius * math.sin(ang)))
    return pts


def screw_boss(
    design: Any,
    target: str,
    position: Sequence[float],
    *,
    size: str = "M3",
    height: float = 12.0,
    outer_radius: float | None = None,
    hole_depth: float | None = None,
    axis: Sequence[float] = (0.0, 0.0, 1.0),
    fit: FitClass = "print",
) -> None:
    """Join a 3D-printable screw boss onto ``target`` and cut its pilot hole."""
    tr = tap_radius(size, fit=fit)
    orad = outer_radius if outer_radius is not None else max(tr + 2.2, tr * 2.4)
    depth = hole_depth if hole_depth is not None else max(height - 2.0, 1.0)
    base = [float(position[0]), float(position[1]), float(position[2])]
    ax = [float(axis[0]), float(axis[1]), float(axis[2])]
    norm = math.sqrt(ax[0] ** 2 + ax[1] ** 2 + ax[2] ** 2)
    if norm <= 0:
        raise ValueError("screw_boss axis must be non-zero")
    ux, uy, uz = ax[0] / norm, ax[1] / norm, ax[2] / norm

    design.cmd.solid.cylinder(
        base=base,
        axis=[ux, uy, uz],
        radius=orad,
        height=height,
        operation="join",
        targets=[target],
    )
    hole_base = [
        base[0] - 0.5 * ux,
        base[1] - 0.5 * uy,
        base[2] - 0.5 * uz,
    ]
    design.cmd.solid.cylinder(
        base=hole_base,
        axis=[ux, uy, uz],
        radius=tr,
        height=depth + 0.5,
        operation="cut",
        targets=[target],
    )


def pcb_standoffs(
    design: Any,
    target: str,
    center_xy: Sequence[float],
    hole_spacing_xy: Sequence[float],
    *,
    base_z: float,
    height: float,
    size: str = "M2.5",
    fit: FitClass = "print",
) -> list[tuple[float, float]]:
    """Add 4 corner PCB standoffs with pilot holes and return their (x, y) coords."""
    cx, cy = float(center_xy[0]), float(center_xy[1])
    hx, hy = float(hole_spacing_xy[0]) / 2.0, float(hole_spacing_xy[1]) / 2.0
    corners = [
        (cx - hx, cy - hy),
        (cx + hx, cy - hy),
        (cx + hx, cy + hy),
        (cx - hx, cy + hy),
    ]
    for sx, sy in corners:
        screw_boss(
            design,
            target,
            [sx, sy, base_z],
            size=size,
            height=height,
            fit=fit,
        )
    return corners


def airfoil_section_points(
    chord: float,
    thickness: float,
    camber: float,
    pitch_deg: float,
    *,
    du: float = 0.0,
    dv: float = 0.0,
    n: int = 16,
) -> list[list[float]]:
    """Return a closed smooth NACA-style cambered airfoil contour rotated by ``pitch_deg``."""
    beta = np.linspace(0.0, np.pi, max(n // 2, 4) + 1)
    xc = 0.5 * (1.0 - np.cos(beta))
    yt = (
        5.0
        * thickness
        * chord
        * (
            0.2969 * np.sqrt(np.clip(xc, 0, 1))
            - 0.1260 * xc
            - 0.3516 * xc**2
            + 0.2843 * xc**3
            - 0.0880 * xc**4
        )
    )
    yc = 4.0 * camber * chord * xc * (1.0 - xc)
    xu = (xc - 0.42) * chord
    zu = yc + yt
    xl = (xc[-2:0:-1] - 0.42) * chord
    zl = (yc - yt)[-2:0:-1]
    xs = np.concatenate([xu, xl])
    zs = np.concatenate([zu, zl])
    rad = math.radians(pitch_deg)
    ca, sa = math.cos(rad), math.sin(rad)
    return [
        [float(x_loc * ca - z_loc * sa + du), float(x_loc * sa + z_loc * ca + dv)]
        for x_loc, z_loc in zip(xs, zs, strict=True)
    ]


def loft_airfoil_blade(
    design: Any,
    *,
    hub_origin: Sequence[float],
    stations: Sequence[tuple[float, float, float, float, float, float, float]],
    body_name: str = "blade_0",
    sketch_prefix: str = "sk_blade_sec",
) -> str:
    """Loft a 3D twisted cambered airfoil blade extending along +Y from ``hub_origin``.

    Each station tuple is ``(radius_y, chord, thickness_ratio, camber, pitch_deg, du_x, dv_z)``.
    """
    hx, hy, hz = float(hub_origin[0]), float(hub_origin[1]), float(hub_origin[2])
    sections: list[dict[str, Any]] = []
    for idx, (ry, chord, thick, camb, pitch, du, dv) in enumerate(stations):
        sk_name = f"{sketch_prefix}_{idx}"
        design.cmd.sketch.create(
            plane={
                "origin": [hx, hy + float(ry), hz],
                "x_dir": [1, 0, 0],
                "y_dir": [0, 0, 1],
            },
            name=sk_name,
        )
        pts = airfoil_section_points(chord, thick, camb, pitch, du=du, dv=dv)
        design.cmd.sketch.spline.fit_point(points=pts, periodic=True, sketch=sk_name)
        design.cmd.sketch.finish()
        sections.append({"sketch": sk_name})
    design.cmd.solid.loft(sections=sections, body_name=body_name)
    return body_name


def array_blades(
    design: Any,
    source_body: str,
    *,
    origin: Sequence[float],
    axis: Sequence[float],
    count: int,
    prefix: str = "blade",
) -> list[str]:
    """Copy-rotate ``source_body`` into ``count`` evenly spaced radial blades."""
    if count < 1:
        raise ValueError("array_blades count must be >= 1")
    names = [source_body]
    orig = [float(origin[0]), float(origin[1]), float(origin[2])]
    ax = [float(axis[0]), float(axis[1]), float(axis[2])]
    for i in range(1, count):
        bname = f"{prefix}_{i}"
        names.append(bname)
        design.cmd.solid.move(
            bodies=[source_body],
            origin=orig,
            axis=ax,
            angle=i * (360.0 / count),
            copy=True,
            body_name=bname,
        )
    return names


def insert_iso_fasteners(
    design: Any,
    family: str,
    size: str,
    placements: Sequence[dict[str, Any]],
    *,
    length: float | None = None,
    name: str | None = None,
) -> Any:
    """Insert ISO standard fasteners/bearings via SolidCraft's built-in parts library."""
    kwargs: dict[str, Any] = {
        "family": family,
        "size": size,
        "placements": list(placements),
    }
    if length is not None:
        kwargs["length"] = length
    if name is not None:
        kwargs["name"] = name
    return design.cmd.parts.insert(**kwargs)
