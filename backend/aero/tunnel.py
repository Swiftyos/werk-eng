"""Reusable nested Metal tunnel. No project paths or implicit CAD conventions."""

import argparse
import hashlib
import json
import subprocess
import sys
import tempfile
import time
from importlib.metadata import version
from pathlib import Path

import disks
import numpy as np
import refinement
from geometry import classify, cuts, prepare

HERE = Path(__file__).resolve().parent
CRATES = HERE.parent / "rust/crates"


def build(tmp):
    lib = tmp / "libengbench_numerics.rlib"
    rust = ["rustc", "--edition=2021", "-O"]
    subprocess.run(
        rust
        + [
            "--crate-type=rlib",
            "--crate-name=engbench_numerics",
            CRATES / "engbench-numerics/src/lib.rs",
            "-o",
            lib,
        ],
        check=True,
    )
    subprocess.run(
        ["clang", "-O2", "-fobjc-arc", "-c", HERE / "metal.m", "-o", tmp / "metal.o"],
        check=True,
    )
    subprocess.run(
        rust
        + [
            HERE / "gpu.rs",
            "--extern",
            f"engbench_numerics={lib}",
            "-C",
            f"link-arg={tmp}/metal.o",
            "-lframework=Metal",
            "-lframework=Foundation",
            "-lobjc",
            "-o",
            tmp / "tunnel",
        ],
        check=True,
    )
    return tmp / "tunnel"


def simulate(binary, folder, mesh, c, dx, info):
    begin = time.monotonic()
    origin = np.array(c["origin"], float)
    size = np.array(c["size"], float)
    ref = np.array(c["reference"], float)
    shape = np.rint(size / dx).astype(int)
    dt = c["dt"]
    steps = round(c["duration"] / dt)
    u = c["speed"] * dt / dx
    nu = c["nu"] * dt / dx**2
    if (
        (shape < 8).any()
        or shape[0] % 4
        or not np.allclose(size / dx, shape, rtol=0, atol=1e-7)
    ):
        raise ValueError(
            "Use integral dimensions >=8 and X divisible by four on every grid"
        )
    if not 0 <= u <= 0.12 or not 0 < nu < 0.5 or not 1 <= steps <= 1000000:
        raise ValueError("Check cell budget, time step, speed and viscosity")
    cfg = c.get("refinement", {})
    if "pilot" in cfg:
        ratio = 2 ** (cfg["levels"] - 1)
        pilot = cfg["pilot"]
        if (
            ratio < 2
            or cfg.get("padding", 0) != 0
            or not 0 < pilot["duration"] <= c["duration"]
        ):
            raise ValueError(
                "Pilot needs multiple levels, no extra padding and positive duration within case"
            )
        pilot_dir = folder / "pilot"
        pilot_dir.mkdir()
        stats = info["pilot"] = {}
        _, flow = simulate(
            binary,
            pilot_dir,
            mesh,
            dict(c, refinement={}, dt=dt * ratio, duration=pilot["duration"]),
            dx * ratio,
            stats,
        )
        stats["tags"] = refinement.tags(
            flow, origin, dx * ratio, c["speed"], pilot["threshold_m_s"]
        )
        c = dict(c, _pilot_bounds=stats["tags"]["bounds"])
        del flow
    levels, parents = refinement.hierarchy(c, mesh, dx, shape, steps)
    cells = [int(np.prod(np.array(g["shape"], object))) for g in levels]
    if sum(cells) > 50000000:
        raise ValueError("Combined grid exceeds cell budget")
    info.update(
        levels=levels,
        uniform_shape=shape.tolist(),
        updates=sum(n * (steps // (2**i)) for i, n in enumerate(cells)),
        uniform_updates=int(np.prod(shape.astype(object))) * steps,
    )
    origin = np.array(levels[0]["origin"])
    shape = np.array(levels[0]["shape"])
    info.update(
        shape=shape.tolist(),
        dx=dx,
        steps=steps,
        lattice_speed=u,
        lattice_viscosity=nu,
        flow_throughs=steps * dt * c["speed"] / size[0],
    )
    mask, stats = classify(mesh, shape, origin, dx)
    info.update(stats)
    rows, reaction, stats = disks.prepare(
        c.get("disks", []), mask, origin, dx, ref, c["rho"], dt, c["speed"]
    )
    if stats["peak_increment"] > 0.05:
        raise ValueError("Disk increment exceeds 0.05 lattice units; reduce dt")
    info["actuation"] = stats
    rows.tofile(folder / "kicks.bin")
    mask.tofile(folder / "solid.bin")

    def invoke(n):
        proc = subprocess.run(
            [binary, *map(str, [*shape, n, u, nu, *parents])],
            cwd=folder,
            stderr=subprocess.PIPE,
            text=True,
        )
        if proc.returncode:
            raise RuntimeError(proc.stderr)
        return proc.stderr.strip()

    invoke(0)
    links = np.fromfile(folder / "links.bin", "<u4").reshape(-1, 6)
    data, stats = cuts(mesh, links, mask, origin, dx, ref)
    normals = stats.pop("cut_normals", np.empty((0, 3)))
    info.update(stats)
    data.astype("<f4").tofile(folder / "cuts.bin")
    start = time.monotonic()
    info["device"] = invoke(steps)
    info["execute_seconds"] = time.monotonic() - start
    raw = np.fromfile(folder / "output.bin", "<f4")
    if not np.isfinite(raw).all():
        raise ValueError("Nonfinite solution")
    history = raw[: 6 * steps].reshape(-1, 6).astype(float) * c["rho"] * dx**4 / dt**2
    hover = c["speed"] == 0
    arrays, boundary, errors, peak = refinement.fields(
        raw[6 * steps :], levels, dx / dt if hover else c["speed"], c["rho"], hover
    )
    if peak * dt / dx > 0.25 or max(errors, default=0) > 1e-4 * max(peak, 1e-6):
        raise ValueError("Excessive lattice velocity or restriction mismatch")
    wall = history
    history = history + reaction
    net = sum(
        np.diff(np.take(boundary[..., k], [0, -1], axis=2 - k), axis=2 - k).sum(
            dtype=float
        )
        for k in range(3)
    )
    if hover:
        # Scale by disk flow rather than a vanishing external inlet.
        inlet = (
            sum(
                np.sqrt(d["thrust"] * np.pi * d["radius"] ** 2 / (2 * c["rho"]))
                for d in info["actuation"]["disks"]
            )
            / levels[-1]["dx"] ** 2
        )
        if not inlet and mesh is None and not len(rows):
            inlet = 1.0
    else:
        inlet = boundary[:, :, 0, 0].sum(dtype=float)
    if inlet <= 0:
        raise ValueError("Invalid reference flux")
    info.update(
        volume_flux_error=abs(net) / inlet,
        restriction_error_m_s=errors,
        peak_speed_m_s=peak,
        max_speed_ratio=None if hover else peak / c["speed"],
    )
    np.savez_compressed(
        folder / "solution.npz",
        solid=mask,
        reference=ref,
        dt=dt,
        loads=history,
        wall_loads=wall,
        disk_reaction=reaction,
        links=links,
        cuts=data.astype("f4"),
        normals=normals,
        **arrays,
    )
    np.savetxt(
        folder / "loads.csv",
        np.column_stack([dt * np.arange(1, steps + 1), history]),
        delimiter=",",
        header="time_s,Fx_N,Fy_N,Fz_N,Mx_Nm,My_Nm,Mz_Nm",
        comments="",
    )
    info["total_seconds"] = time.monotonic() - begin
    return history, arrays["wind"]


def compare(old, new, c):
    old, new = np.asarray(old), np.asarray(new)
    absolute = np.asarray(c["absolute"])
    delta = np.abs(old - new)
    flips = old * new < 0
    passed = (delta <= np.maximum(absolute, abs(new) * c["relative"])) & ~(
        flips & (np.maximum(abs(old), abs(new)) > absolute)
    )
    return dict(
        delta=delta.tolist(),
        relative_to_new=[
            float(d / abs(n)) if abs(n) > a else None
            for d, n, a in zip(delta, new, absolute, strict=True)
        ],
        sign_reversed=flips.tolist(),
        components_pass=passed.tolist(),
        passed=bool(passed.all()),
    )


def monitor(history, info, c):
    n = round(c["window"] / c["dt"])
    if n < 2 or len(history) - 3 * n < max(
        1, round((c["size"][0] / c["speed"] if c["speed"] else c["startup"]) / c["dt"])
    ):
        raise ValueError("Require one startup transit plus three complete windows")
    windows = history[-3 * n :].reshape(3, n, 6)
    means = windows.mean(axis=1)
    drift = [compare(means[i], means[i + 1], c) for i in range(2)]
    if c.get("disks"):
        # A large constant propulsor reaction must not hide wall-load drift.
        reaction = np.sum([d["reaction"] for d in info["actuation"]["disks"]], axis=0)
        info["wall_means"] = (means - reaction).tolist()
        info["wall_drift"] = [
            compare(means[i] - reaction, means[i + 1] - reaction, c) for i in range(2)
        ]
    info.update(
        window_steps=n,
        means=means.tolist(),
        std=windows.std(axis=1).tolist(),
        drift=drift,
        passed=bool(
            all(d["passed"] for d in drift + info.get("wall_drift", []))
            and (bool(c.get("disks")) or means[-1, 0] > 0)
            and info["volume_flux_error"] <= c["flux_limit"]
        ),
    )
    return means[-1]


def validate(c):
    if (
        "_pilot_bounds" in c
        or type(c.get("refinement", {}).get("levels", 1)) is not int
        or not 1 <= c.get("refinement", {}).get("levels", 1) <= 4
    ):
        raise ValueError("Invalid refinement settings")
    for key in ["origin", "size", "reference", "absolute", "grids"]:
        a = np.asarray(c[key], float)
        if (
            a.ndim != 1
            or not np.isfinite(a).all()
            or (
                len(a) < 3
                if key == "grids"
                else len(a) != (6 if key == "absolute" else 3)
            )
        ):
            raise ValueError(key)
    if not (np.diff(c["grids"]) < 0).all():
        raise ValueError("Supply at least three distinct spacings in decreasing order")
    if (
        not np.isfinite(c["speed"])
        or c["speed"] < 0
        or (
            c["speed"] == 0
            and (
                not c.get("disks") or not np.isfinite(c["startup"]) or c["startup"] <= 0
            )
        )
    ):
        raise ValueError(
            "Zero wind requires disks and explicit positive startup seconds"
        )
    values = [
        *c["size"],
        *c["grids"],
        *c["absolute"],
        *[
            c[k]
            for k in (
                "scale",
                "rho",
                "nu",
                "dt",
                "duration",
                "window",
                "relative",
                "flux_limit",
            )
        ],
    ]
    if (
        not np.isfinite(values).all()
        or min(values) <= 0
        or max(c["relative"], c["flux_limit"]) >= 1
    ):
        raise ValueError("Invalid physical inputs or tolerances")


def hashes(paths):
    return {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}


def run(case, out, benchmark=False):
    out.mkdir(parents=True, exist_ok=False)
    report = {"status": "incomplete", "geometry": {}, "grids": [], "comparisons": []}

    def save():
        (out / "report.json").write_text(
            json.dumps(report, indent=2, allow_nan=False) + "\n"
        )

    try:
        c = json.loads(case.read_text())
        validate(c)
        report["case"] = c
        if benchmark and (c["speed"], c["rho"], c["nu"], c["scale"]) != (
            1,
            1,
            0.002,
            1,
        ):
            raise ValueError(
                "Re=100 sphere benchmark requires the original physical inputs"
            )
        if benchmark:
            import trimesh

            model = out / "sphere.glb"
            trimesh.creation.icosphere(subdivisions=3, radius=0.1).export(model)
        else:
            model = (case.parent / c["model"]).resolve()
            if model.suffix.lower() not in (".glb", ".stl"):
                raise ValueError("Use a self-contained GLB or STL")
        paths = [
            case,
            model,
            *[
                HERE / name
                for name in (
                    "geometry.py",
                    "tunnel.py",
                    "wall.metal",
                    "transfer.metal",
                    "disks.py",
                    "refinement.py",
                    "gpu.rs",
                    "metal.m",
                    "requirements.txt",
                )
            ],
            CRATES / "engbench-gpu/src/chip.rs",
            CRATES / "engbench-lbm/src/fluid.rs",
            *sorted((CRATES / "engbench-numerics/src").glob("*.rs")),
        ]
        report["inputs"] = hashes(paths)
        report["versions"] = {
            p: version(p)
            for p in ["numpy", "scipy", "trimesh", "manifold3d", "embreex", "networkx"]
        }
        report["versions"]["python"] = sys.version
        report["versions"].update(
            {
                p: subprocess.check_output([p, "--version"], text=True).splitlines()[0]
                for p in ["rustc", "clang"]
            }
        )
        mesh = prepare(model, c["scale"], report["geometry"])
        exterior = out / "exterior.npz"
        np.savez(exterior, vertices=mesh.vertices, faces=mesh.faces)
        paths.append(exterior)
        report["inputs"].update(hashes([exterior]))
        from trimesh import Trimesh

        with np.load(exterior) as arrays:
            mesh = Trimesh(**arrays, process=False)
        previous = None
        with tempfile.TemporaryDirectory() as tmp:
            binary = build(Path(tmp))
            empty = out / "empty"
            empty.mkdir()
            info = report["empty"] = {}
            dx = c["grids"][-1]
            h, w = simulate(
                binary,
                empty,
                None,
                dict(
                    c,
                    disks=[],
                    refinement={},
                    size=[16 * dx] * 3,
                    duration=64 * c["dt"],
                ),
                dx,
                info,
            )
            info["speed_error"] = float(
                np.max(abs(w / c["speed"] - [1, 0, 0]) if c["speed"] else abs(w))
            )
            if np.any(h) or info["speed_error"] > 0.001:
                raise ValueError("Empty tunnel failed")
            for i, dx in enumerate(c["grids"]):
                folder = out / f"grid-{i}"
                folder.mkdir()
                info = {}
                report["grids"].append(info)
                history, _ = simulate(binary, folder, mesh, c, dx, info)
                mean = monitor(history, info, c)
                if previous is not None:
                    comparison = compare(previous, mean, c)
                    if c.get("disks"):
                        comparison["wall"] = compare(
                            report["grids"][-2]["wall_means"][-1],
                            info["wall_means"][-1],
                            c,
                        )
                        comparison["passed"] &= comparison["wall"]["passed"]
                    report["comparisons"].append(comparison)
                if i == len(c["grids"]) - 1 and c.get("refinement", {}).get(
                    "check_uniform"
                ):
                    check = report["uniform"] = {}
                    folder = out / "uniform"
                    folder.mkdir()
                    raw, _ = simulate(
                        binary, folder, mesh, dict(c, refinement={}), dx, check
                    )
                    check["comparison"] = compare(mean, monitor(raw, check, c), c)
                    if c.get("disks"):
                        check["wall"] = compare(
                            info["wall_means"][-1], check["wall_means"][-1], c
                        )
                        check["passed"] &= check["wall"]["passed"]
                    check["passed"] &= check["comparison"]["passed"]
                previous = mean
                save()
        passed = all(d["passed"] for d in report["grids"] + report["comparisons"])
        passed = passed and report.get("uniform", {}).get("passed", True)
        if benchmark:
            cd = float(previous[0] / (0.005 * np.pi))
            # Schiller-Naumann, at Re=100. Screening tolerance, not validation.
            expected = 0.24 * (1 + 0.15 * 100**0.687)
            symmetry = bool((abs(previous[1:]) <= c["absolute"][1:]).all())
            report["benchmark"] = dict(
                cd=cd, reference=expected, symmetry=symmetry, relative_limit=0.1
            )
            passed = passed and symmetry and abs(cd / expected - 1) <= 0.1
        if hashes(paths) != report["inputs"]:
            raise ValueError("Inputs changed during the run")
        report["outputs"] = hashes(
            sorted(out.rglob("solution.npz")) + sorted(out.rglob("loads.csv"))
        )
        report["status"] = "screen_pass" if passed else "unresolved"
        save()
        return passed
    except Exception as exc:
        report.update(status="failed", error=str(exc))
        save()
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", help="JSON case file or the word benchmark")
    parser.add_argument("output", type=Path, help="New evidence directory")
    args = parser.parse_args()
    bench = args.case == "benchmark"
    passed = run(
        HERE / "sphere.json" if bench else Path(args.case).resolve(),
        args.output.resolve(),
        bench,
    )
    print("screen_pass" if passed else "unresolved", args.output / "report.json")
    sys.exit(0 if passed else 2)
