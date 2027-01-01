"""Fail closed if v2312 outputs are missing or incompatible."""

import re

import numpy as np
import trimesh
from tunnel import compare


def wall_stats(folder, mesh):
    # OpenFOAM normals point out of the fluid, hence negative signed volume.
    wall = trimesh.load_mesh(folder / "wall.stl")
    area_error = float(abs(wall.area / mesh.area - 1))
    volume_error = float(abs(-wall.volume / mesh.volume - 1))
    return dict(
        shells=int(wall.body_count),
        expected_shells=int(mesh.body_count),
        area_fraction_error=area_error,
        volume_fraction_error=volume_error,
        passed=bool(
            wall.is_watertight
            and wall.is_winding_consistent
            and wall.body_count == mesh.body_count
            and max(area_error, volume_error) <= 0.05
        ),
    )


def mesh_stats(folder):
    surface = (folder / "surface.log").read_text()
    mesh = (folder / "mesh.log").read_text()
    check = (folder / "check.log").read_text()
    if not (
        "Surface is closed." in surface
        and "Surface is not self-intersecting" in surface
        and "Snapped mesh :" in mesh
        and "Finished meshing without any errors" in mesh
        and "Mesh OK." in check
        and "Number of regions: 1 (OK)" in check
    ):
        raise ValueError("Surface, snapping or mesh check failed")

    def number(pattern):
        m = re.search(pattern, check)
        if not m:
            raise ValueError("Missing checkMesh statistic: " + pattern)
        return int(m[1])

    faces = number(r"\bbody\s+(\d+)\s+\d+\s+ok \(closed")
    added = re.findall(r"Added (\d+) out of (\d+) cells", mesh)
    if not added or not faces:
        raise ValueError("Missing layer or body statistics")
    layers = int(added[-1][0]) / faces
    return dict(
        cells=number(r"\bcells:\s+(\d+)"),
        body_faces=faces,
        mean_layers=layers,
        checkMesh=True,
        layers_pass=2.7 <= layers <= 3,
    )


def history(path, n, width):
    a = np.loadtxt(path, ndmin=2)
    if (
        a.shape != (n, width)
        or not np.isfinite(a).all()
        or not np.array_equal(a[:, 0], np.arange(1, n + 1))
    ):
        raise ValueError(f"Invalid or incomplete history: {path}")
    return a[:, 1:]


def loads(folder, n, reference):
    parts = []
    for name in ("force", "moment"):
        path = folder / "postProcessing/loads/0" / (name + ".dat")
        with path.open() as stream:
            header = "".join(stream.readline() for _ in range(4))
        center = re.search(r"CofR\s+:\s+\(([^)]+)\)", header)
        expected = ["Time"] + [
            f"{term}_{axis}"
            for term in ("total", "pressure", "viscous")
            for axis in "xyz"
        ]
        if (
            not center
            or header.splitlines()[-1].split()[1:] != expected
            or not np.allclose(
                list(map(float, center[1].split())), reference, atol=1e-13, rtol=1e-13
            )
        ):
            raise ValueError("Check load frame and column names")
        parts.append(history(path, n, 10).reshape(n, 3, 3))
    values = np.concatenate(parts, axis=2)
    if not np.allclose(
        values[:, 0], values[:, 1] + values[:, 2], atol=1e-13, rtol=1e-10
    ):
        raise ValueError("Inconsistent pressure + viscous loads")
    return values


def analyze(folder, n, w, c, model):
    result = mesh_stats(folder)
    a = loads(folder, n, c["reference"])
    windows = a[-3 * w :].reshape(3, w, 3, 6)
    means = windows.mean(axis=1)
    drift = [compare(means[i, 0], means[i + 1, 0], c) for i in range(2)]
    post = folder / "postProcessing"
    inlet, outlet = [
        history(post / (p + "Flow/0/surfaceFieldValue.dat"), n, 2)[-w:, 0]
        for p in ("inlet", "outlet")
    ]
    if (inlet >= 0).any() or (outlet <= 0).any():
        raise ValueError("Invalid flow direction")
    flux = float(np.max(abs((inlet + outlet) / inlet)))
    time, patch, lo, hi, avg = np.loadtxt(
        post / "wallUnits/0/yPlus.dat", dtype=str, skiprows=2
    )
    lo, hi, avg = map(float, (lo, hi, avg))
    if (
        int(time) != n
        or patch != "body"
        or not 0 <= lo <= avg <= hi
        or not 0 < hi < np.inf
    ):
        raise ValueError("Invalid or stale yPlus")
    log = (folder / "solve.log").read_text()
    if not log.rstrip().endswith("End"):
        raise ValueError("Incomplete solve")
    residuals = {}
    for field in ["Ux", "Uy", "Uz", "p"] + (["omega", "k"] if model == "sst" else []):
        series = np.array(
            re.findall(rf"Solving for {field}, Initial residual = ([^,]+),", log), float
        )
        if len(series) != n or not np.isfinite(series).all() or (series < 0).any():
            raise ValueError("Missing or invalid residuals: " + field)
        residuals[field] = float(series[-w:].max())
    result.update(
        window_means={
            key: means[:, i].tolist()
            for i, key in enumerate(["total", "pressure", "viscous"])
        },
        total_std=windows[:, :, 0].std(axis=1).tolist(),
        drift=drift,
        final_window_max_flux_error=flux,
        final_window_max_initial_residual=residuals,
        y_plus=dict(min=lo, max=hi, average=avg),
        passed=bool(
            result["layers_pass"]
            and hi <= 1
            and flux <= c["flux_limit"]
            and max(residuals.values()) <= 1e-4
            and means[-1, 0, 0] > 0
            and all(x["passed"] for x in drift)
        ),
    )
    return result
