"""Plan cell-centred nested patches, finest first. No rounded domain changes."""

import math

import numpy as np


def hierarchy(c, mesh, dx, shape, steps):
    cfg = c.get("refinement", {})
    levels = cfg.get("levels", 1)
    if type(levels) is not int or not 1 <= levels <= 4:
        raise ValueError("refinement.levels must be 1 through 4")
    ratio = 2 ** (levels - 1)
    if steps % ratio or (shape % ratio).any() or shape[0] % (4 * ratio):
        raise ValueError("Domain and step count must align with coarsest level")
    origin = np.array(c["origin"], float)
    grid = [
        dict(origin=origin.tolist(), shape=(shape // ratio).tolist(), dx=dx * ratio)
    ]
    if min(grid[0]["shape"]) < 8:
        raise ValueError("Coarsest grid needs at least eight cells per axis")
    if levels == 1:
        return grid, []
    wake = float(cfg.get("wake", 0))
    padding = float(cfg.get("padding", 0))
    if min(wake, padding) < 0 or not math.isfinite(wake + padding):
        raise ValueError("Invalid wake length or padding")
    bounds = []
    if mesh is not None:
        bounds.extend(mesh.bounds)
        bounds.append(mesh.bounds[1] + [wake, 0, 0])
    for d in c.get("disks", []):
        axis = np.asarray(d["axis"], float)
        axis = axis / np.linalg.norm(axis)
        extent = d["radius"] * np.sqrt(np.maximum(0, 1 - axis**2))
        for t in (0, wake):
            p = d["center"] + axis * t
            bounds.extend([p - extent, p + extent])
    if "_pilot_bounds" in c:
        bounds.extend(c["_pilot_bounds"])
    if not bounds:
        bounds = [origin + np.asarray(c["size"]) / 2]
    if not np.isfinite(bounds).all():
        raise ValueError("Invalid refinement target")
    lower = np.min(bounds, axis=0) - padding
    upper = np.max(bounds, axis=0) + padding
    args = []
    for j in range(1, levels):
        parent = grid[-1]
        step = parent["dx"]
        dims = np.array(parent["shape"])
        # Extra space for all finer interpolation stencils; +X pairs ensure
        # the vectorized child collision shader has an integral group width.
        lo = np.floor((lower - origin) / step).astype(int) - 4
        hi = np.ceil((upper - origin) / step).astype(int) + 4
        hi[0] += (hi[0] - lo[0]) % 2
        if (lo < 2).any() or (hi > dims - 2).any():
            raise ValueError(
                f"Level {j} lacks halo clearance: enlarge domain or reduce refinement"
            )
        origin = origin + step * lo
        args.insert(0, [*dims, *lo])
        grid.append(
            dict(
                origin=origin.tolist(),
                shape=(2 * (hi - lo)).tolist(),
                dx=step / 2,
                offset=lo.tolist(),
            )
        )
    return grid[::-1], sum(args, [])


def fields(raw, levels, scale, rho, hover):
    arrays = {}
    pos = 0
    errors = []
    peak = 0
    last = None
    for i, level in enumerate(levels):
        shape = level["shape"]
        end = pos + 4 * math.prod(shape)
        block = raw[pos:end].reshape(*shape[::-1], 4)
        pos = end
        key = f"level{i}_" if i else ""
        wind = block[..., :3] * scale
        peak = max(peak, float(np.linalg.norm(wind, axis=-1).max()))
        arrays[key + "wind"] = wind
        arrays[key + "origin"] = np.array(level["origin"])
        arrays[key + "dx"] = level["dx"]
        if hover:
            arrays[key + "pressure_pa"] = block[..., 3] * (rho * scale**2)
        else:
            arrays[key + "cp"] = block[..., 3]
        if last is not None:
            child = levels[i - 1]
            x, y, z = child["offset"]
            a, b, c = np.array(child["shape"]) // 2
            avg = last.reshape(c, 2, b, 2, a, 2, 3).mean((1, 3, 5))
            errors.append(
                float(np.max(abs(avg - wind[z : z + c, y : y + b, x : x + a])))
            )
        last = wind
    if pos != len(raw):
        raise ValueError("Unexpected field size")
    return arrays, wind, errors, peak


def tags(wind, origin, dx, speed, threshold):
    """Select non-uniform pilot flow inside the admissible patch envelope."""
    if not np.isfinite(threshold) or threshold <= 0:
        raise ValueError("pilot threshold must be positive m/s")
    anomaly = np.linalg.norm(wind - [speed, 0, 0], axis=-1) > threshold
    # Symmetric clearance plus one extra X pair cell for alignment.
    active = anomaly[6:-6, 6:-6, 7:-7]
    count = int(active.sum())
    bounds = []
    if count:
        xyz = np.argwhere(active)[:, ::-1] + [7, 6, 6]
        bounds = (
            np.array(origin) + (np.stack([xyz.min(0), xyz.max(0)]) + 0.5) * dx
        ).tolist()
    return dict(
        bounds=bounds,
        selected=count,
        clipped=int(anomaly.sum() - count),
        threshold_m_s=threshold,
    )
