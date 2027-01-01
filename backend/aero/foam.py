"""Cross-check an archived stationary tunnel run with serial steady OpenFOAM."""

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import trimesh
import tunnel
from foam_case import generate
from foam_post import analyze, wall_stats

IMAGE = "opencfd/openfoam-run:2312@sha256:8d411a033af4a841c98ccaab7a49407812a6d78ba22e501fa1c92b2038d39a76"
SCRIPT = """
source /usr/lib/openfoam/openfoam2312/etc/bashrc || exit 1
set -e
simpleFoam -help > version.log
grep 'OpenFOAM-2312' version.log
surfaceCheck -checkSelfIntersection constant/triSurface/body.stl > surface.log 2>&1
grep 'Surface is closed.' surface.log
grep 'Surface is not self-intersecting' surface.log
blockMesh > block.log 2>&1
snappyHexMesh -overwrite > mesh.log 2>&1
checkMesh > check.log 2>&1
grep 'Mesh OK' check.log
surfaceMeshExtract -patches '(body)' -time 0 wall.stl > wall.log 2>&1
simpleFoam > solve.log 2>&1
"""


def digest(p):
    with p.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def hashes(paths):
    return {str(p): digest(p) for p in paths}


def archive(root, pin=None, *, allow_powered=False):
    report = root / "report.json"
    sha = digest(report)
    if pin is not None and sha != pin:
        raise ValueError("Unexpected report SHA256")
    r = json.loads(report.read_text())
    c = r["case"]
    if not allow_powered and c.get("disks") not in (None, []):
        raise ValueError("Powered disks are not supported")
    tunnel.validate(c)
    if r["status"] not in ("unresolved", "screen_pass"):
        raise ValueError("Need a completed tunnel archive")
    checked = {report: sha}

    def verify(section, name):
        # Never follow absolute paths supplied in a report. Allow a relocated archive.
        matches = [v for k, v in r[section].items() if Path(k).match(name)]
        path = root / name
        if matches != [digest(path)]:
            raise ValueError(f"Missing, ambiguous or changed hash for {name}")
        checked[path] = matches[0]
        return path

    with np.load(verify("inputs", "exterior.npz"), allow_pickle=False) as arrays:
        mesh = trimesh.Trimesh(
            vertices=arrays["vertices"], faces=arrays["faces"], process=False
        )
    exterior = r["geometry"]["exterior"]
    if (
        not mesh.is_volume
        or len(mesh.faces) != exterior["faces"]
        or not np.array_equal(mesh.bounds, exterior["bounds_m"])
    ):
        raise ValueError("Invalid exterior")
    for i, (dx, g) in enumerate(zip(c["grids"], r["grids"], strict=True)):
        data = np.loadtxt(
            verify("outputs", f"grid-{i}/loads.csv"), delimiter=",", skiprows=1, ndmin=2
        )
        n = round(c["duration"] / c["dt"])
        if (
            g["dx"] != dx
            or g["steps"] != n
            or data.shape != (n, 7)
            or not np.isfinite(data).all()
            or not np.allclose(
                data[:, 0], c["dt"] * np.arange(1, n + 1), rtol=1e-12, atol=0
            )
        ):
            raise ValueError("Grid or sample mismatch")
        check = dict(volume_flux_error=g["volume_flux_error"])
        if c.get("disks"):
            check["actuation"] = g["actuation"]
        tunnel.monitor(data[:, 1:], check, c)
        if allow_powered and r["status"] == "screen_pass" and not check["passed"]:
            raise ValueError("Archived grid failed recheck")
        if not np.allclose(check["means"], g["means"], rtol=1e-12, atol=1e-15):
            raise ValueError("Archived means differ from verified history")
    return r, mesh, checked


def solve(folder):
    with (folder / "runtime.log").open("w") as log:
        subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--network",
                "none",
                "--entrypoint",
                "bash",
                "-v",
                f"{folder}:/work",
                "-w",
                "/work",
                IMAGE,
                "-c",
                SCRIPT,
            ],
            stdout=log,
            stderr=subprocess.STDOUT,
            check=True,
        )


def run(args):
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=False)
    report = dict(
        status="incomplete",
        image=IMAGE,
        solver="steady simpleFoam",
        scope="Numerical screen only; steady iterations vs transient tunnel means; different outer BC and closure",
        comparison_order="[Fx,Fy,Fz,Mx,My,Mz], N and N m; relative to newer/finer or OpenFOAM",
        limits=dict(
            max_initial_residual=1e-4,
            max_y_plus=1,
            min_mean_layers=2.7,
            max_wall_fraction_error=0.05,
        ),
        model=args.model,
        iterations=args.iterations,
        window=args.window,
        grids=[],
        comparisons=[],
        python=sys.version,
        numpy=np.__version__,
        trimesh=trimesh.__version__,
        argv=sys.argv,
    )

    def save():
        (out / "report.json").write_text(
            json.dumps(report, indent=2, allow_nan=False) + "\n"
        )

    save()
    try:
        if args.window < 2 or args.iterations < 4 * args.window:
            raise ValueError("Require startup and three windows of >=2 iterations")
        here = Path(__file__).resolve().parent
        inputs = {
            here / name: digest(here / name)
            for name in (
                "foam.py",
                "foam_case.py",
                "foam_post.py",
                "geometry.py",
                "tunnel.py",
            )
        }
        r, mesh, checked = archive(args.archive.resolve(), args.report_sha256)
        inputs.update(checked)
        c = r["case"]
        report.update(
            case=c,
            tunnel_status=r["status"],
            inputs={str(p): v for p, v in inputs.items()},
        )
        previous = None
        for i, dx in enumerate(c["grids"]):
            folder = out / f"grid-{i}"
            spec = generate(folder, mesh, c, dx, args.iterations, args.model)
            if i and spec["background"] == report["grids"][-1]["background"]:
                raise ValueError("Duplicate rounded background grid")
            spec.update(
                dx=dx, generated=hashes(p for p in folder.rglob("*") if p.is_file())
            )
            report["grids"].append(spec)
            save()
            if args.prepare:
                continue
            solve(folder)
            spec.update(analyze(folder, args.iterations, args.window, c, args.model))
            spec["wall"] = wall_stats(folder, mesh)
            spec["passed"] &= spec["wall"]["passed"]
            current = spec["window_means"]["total"][-1]
            baseline = r["grids"][i]["means"][-1]
            spec.update(
                tunnel_mean=baseline, versus_tunnel=tunnel.compare(baseline, current, c)
            )
            if previous is not None:
                report["comparisons"].append(tunnel.compare(previous, current, c))
            previous = current
            save()
        if hashes(inputs) != report["inputs"] or any(
            hashes(map(Path, g["generated"])) != g["generated"] for g in report["grids"]
        ):
            raise ValueError("Inputs changed during run")
        if args.prepare:
            report["status"] = "prepared"
        else:
            ok = (
                r["status"] == "screen_pass"
                and all(
                    g["passed"] and g["versus_tunnel"]["passed"]
                    for g in report["grids"]
                )
                and all(x["passed"] for x in report["comparisons"])
            )
            report["status"] = "screen_pass" if ok else "unresolved"
            report["outputs"] = hashes(
                p for p in out.glob("grid-*/**/*") if p.is_file()
            )
        save()
        return report["status"]
    except Exception as exc:
        report.update(status="failed", error=str(exc))
        save()
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--model", choices=["laminar", "sst"], required=True)
    parser.add_argument("--iterations", type=int, default=400)
    parser.add_argument("--window", type=int, default=50)
    parser.add_argument("--report-sha256")
    parser.add_argument(
        "--prepare",
        action="store_true",
        help="Generate only; no Docker or numerical result",
    )
    args = parser.parse_args()
    status = run(args)
    print(status, args.output / "report.json")
    sys.exit(2 if status == "unresolved" else 0)
