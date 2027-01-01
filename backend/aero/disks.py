"""Prescribed actuator disks. See disks.md for frames and model limits."""

import math
from itertools import product

import numpy as np


def _numeric(value, name, shape):
    a = np.asarray(value)
    if a.shape != shape or a.dtype.kind not in "iuf" or not np.isfinite(a).all():
        raise ValueError(f"{name}: expected finite numeric shape {shape}")
    return float(a) if not shape else a.astype(float)


def _interval(values, query, name):
    n = len(values) if isinstance(values, list) else 0
    grid = _numeric(values, name, (n,))
    if n < 2 or np.any(np.diff(grid) <= 0) or (name == "rpm" and grid[0] < 0):
        raise ValueError(f"invalid {name} grid")
    if not grid[0] <= query <= grid[-1]:
        raise ValueError(f"{name} {query} outside map [{grid[0]}, {grid[-1]}]")
    i = max(0, int(grid.searchsorted(query)) - 1)
    f = (query - grid[i]) / (grid[i + 1] - grid[i])
    return i, np.array([1 - f, f])


def _loads(d, rpm, inflow):
    if ("fixed" in d) == ("map" in d):
        raise ValueError("specify exactly one of fixed or map")
    mode = "fixed" if "fixed" in d else "map"
    data = d[mode]
    if not isinstance(data, dict):
        raise ValueError(f"{mode} must be an object")
    if mode == "map":
        i, u = _interval(data.get("rpm"), rpm, "rpm")
        j, v = _interval(data.get("inflow"), inflow, "inflow")
        shape = len(data["rpm"]), len(data["inflow"])
    loads = []
    for field in ("thrust", "torque"):
        a = _numeric(data.get(field), field, () if mode == "fixed" else shape)
        if np.any(a < 0):
            raise ValueError(f"{field} must be nonnegative")
        if mode == "map":
            a = float(u @ a[i : i + 2, j : j + 2] @ v)
        loads.append(a)
    return mode, *loads


def _deposit(center, axis, radius, thrust, torque, mask, origin, dx):
    # Equal-angle rings; opposing points cancel transverse force and axial-load moment.
    e = np.cross(axis, np.eye(3)[np.argmin(abs(axis))])
    e /= np.linalg.norm(e)
    rings = math.ceil(2 * radius / dx)
    count = 4 * math.ceil(math.pi * radius / dx)
    angle = np.arange(count) * (2 * math.pi / count)
    direction = np.outer(np.cos(angle), e) + np.outer(np.sin(angle), np.cross(axis, e))
    r = (np.arange(rings) + 0.5) * (radius / rings)
    arm = (r[:, None, None] * direction).reshape(-1, 3)
    weight = np.repeat(r / (r.sum() * count), count)
    swirl = torque / (np.dot(r, r**2) / r.sum())
    force = weight[:, None] * (thrust * axis + swirl * np.cross(axis, arm))

    # Cell-centred trilinear weights reproduce both constants and positions.
    p = (center - origin + arm) / dx - 0.5
    base = np.floor(p).astype(np.int64)
    frac = p - base
    nx, ny, _ = mask.shape[::-1]
    ids, values = [], []
    for corner in product((0, 1), repeat=3):
        w = np.where(corner, frac, 1 - frac).prod(axis=1)
        keep = w > 0
        x, y, z = (base[keep] + corner).T
        if mask[z, y, x].any():
            raise ValueError("disk deposition intersects solid cells")
        ids.append(x + 1 + (nx + 2) * (y + 1 + (ny + 2) * (z + 1)))
        values.append(w[keep, None] * force[keep])
    return np.concatenate(ids), np.concatenate(values)


def prepare(disks, mask, origin, dx, reference, rho, dt, speed):
    """Return sparse momentum kicks, body wrench in SI, and JSON diagnostics."""
    if not isinstance(disks, list) or mask.ndim != 3 or mask.dtype != bool:
        raise ValueError("expected disk list and ZYX boolean mask")
    shape = np.array(mask.shape[::-1])
    if min(shape) == 0 or math.prod(int(n) + 2 for n in shape) > 2**32:
        raise ValueError("invalid Chip domain")
    origin = _numeric(origin, "origin", (3,))
    reference = _numeric(reference, "reference", (3,))
    dx, rho, dt, speed = [
        _numeric(a, k, ())
        for k, a in zip(
            ("dx", "rho", "dt", "speed"), (dx, rho, dt, speed), strict=False
        )
    ]
    if min(dx, rho, dt) <= 0 or speed < 0:
        raise ValueError("require positive dx, rho, dt and nonnegative speed")
    reaction = np.zeros(6)
    records, indices, forces = [], [], []
    for d in disks:
        if (
            not isinstance(d, dict)
            or not isinstance(d.get("source"), str)
            or not d["source"].strip()
        ):
            raise ValueError("each disk needs a source")
        center = _numeric(d.get("center"), "center", (3,))
        axis = _numeric(d.get("axis"), "axis", (3,))
        radius, spin, rpm = [
            _numeric(d.get(k), k, ()) for k in ("radius", "spin", "rpm")
        ]
        length = math.hypot(*axis)
        if not 0 < length < math.inf or abs(spin) != 1 or rpm <= 0:
            raise ValueError("require nonzero axis, spin +/-1 and positive rpm")
        axis /= length
        extent = radius * np.sqrt(np.maximum(0, 1 - axis**2))
        margin = np.minimum(center - origin, origin + dx * shape - center) - extent
        if radius < 2 * dx or min(margin) < 1.5 * dx:
            raise ValueError("disk underresolved or too close to boundary")
        inflow = float(speed * axis[0])
        mode, thrust, torque = _loads(d, rpm, inflow)
        ids, f = _deposit(center, axis, radius, thrust, spin * torque, mask, origin, dx)
        indices.append(ids)
        forces.append(f)
        body = -thrust * axis
        moment = np.cross(center - reference, body) - spin * torque * axis
        wrench = np.r_[body, moment]
        reaction += wrench
        records.append(
            dict(
                source=d["source"],
                mode=mode,
                rpm=rpm,
                inflow=inflow,
                thrust=thrust,
                torque=torque,
                spin=spin,
                axis=axis.tolist(),
                center=center.tolist(),
                radius=radius,
                reaction=wrench.tolist(),
            )
        )

    rows = np.empty((0, 4), dtype="<f4")
    peak = 0.0
    if indices:
        ids, inverse = np.unique(np.concatenate(indices), return_inverse=True)
        total = np.zeros((len(ids), 3))
        np.add.at(total, inverse, np.concatenate(forces))
        rows = np.empty((len(ids), 4), dtype="<f4")
        rows.view("<u4")[:, 0] = ids
        rows[:, 1:] = total * (dt**2 / (rho * dx**4))
        peak = float(np.linalg.norm(rows[:, 1:].astype(float), axis=1).max())
        if not math.isfinite(peak) or not np.isfinite(reaction).all():
            raise ValueError("nonfinite disk loading")
    return rows, reaction, dict(disks=records, cells=len(rows), peak_increment=peak)
