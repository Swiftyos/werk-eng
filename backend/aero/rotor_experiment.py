"""Test the actual dimensional disk-map interpolator on a withheld UIUC sweep."""

import argparse
import hashlib
import io
import json
from pathlib import Path

import disks
import numpy as np

BASE = "https://m-selig.ae.illinois.edu/props/volume-1/data/"
FILES = {
    "apce_10x5_pg0820_4005.txt": "088add9d07eae933fb0098c187c980427e5f21525239791095e0dbb4ce2780ee",
    "apce_10x5_kt0823_6005.txt": "1db2ff99dc611079a5aa91f73ed13fb48a1ebe6874b294789e0872b9756c41e6",
    "apce_10x5_kt0821_5000.txt": "3df32a75d9b09452a6cd22f4853a7ce4c09b51e412fda3c6bea247dd7ce09c61",
}
# Common dimensionalization only, not claimed test-day atmosphere or actual blade span.
RHO, D = 1.225, 0.254


def scales(rpm):
    n = rpm / 60
    return n * D, RHO * n**2 * D**4, RHO * n**2 * D**5 / (2 * np.pi)


def read(folder, name):
    raw = (folder / name).read_bytes()
    if hashlib.sha256(raw).hexdigest() != FILES[name]:
        raise ValueError(f"Wrong UIUC file: {name}")
    return np.loadtxt(io.BytesIO(raw), skiprows=1, usecols=(0, 1, 2))


def fit(sweeps):
    rows = []
    for rpm, measurements in sweeps:
        row = measurements * scales(rpm)
        row = row[(row[:, 1:] >= 0).all(axis=1)]
        if len(row) < 2 or np.any(np.diff(row[:, 0]) <= 0):
            raise ValueError("Need increasing positive-load sweep")
        rows.append(row)
    lo = max(r[0, 0] for r in rows)
    hi = min(r[-1, 0] for r in rows)
    if not lo < hi:
        raise ValueError("No common inflow interval")
    v = np.unique(np.concatenate([r[:, 0] for r in rows]))
    v = v[(lo <= v) & (v <= hi)]
    table = dict(rpm=[rpm for rpm, _ in sweeps], inflow=v.tolist())
    for i, name in enumerate(("thrust", "torque"), 1):
        table[name] = [np.interp(v, r[:, 0], r[:, i]).tolist() for r in rows]
    return table


def evaluate(folder):
    low, high, test = FILES
    table = fit([(4005, read(folder, low)), (6005, read(folder, high))])
    rpm = 5000
    velocity, force, torque = scales(rpm)
    points, excluded = [], []
    for j, ct, cp in read(folder, test):
        v = j * velocity
        if not table["inflow"][0] <= v <= table["inflow"][-1]:
            excluded.append(float(j))
            continue
        _, t, q = disks._loads({"map": table}, rpm, v)
        pred = [t / force, q / torque]
        points.append(
            dict(
                J=j,
                inflow=v,
                measured=[ct, cp],
                predicted=pred,
                error=[pred[0] - ct, pred[1] - cp],
            )
        )
    if not points:
        raise ValueError("No comparable measurements")
    errors = np.array([p["error"] for p in points])
    return dict(
        source=BASE,
        sha256=FILES,
        calibration=[low, high],
        held_out=test,
        scope="APC 10x5E dimensional map interpolation only, not wake validation",
        coefficients=["CT", "CP"],
        reference_density=RHO,
        nominal_diameter=D,
        map=table,
        excluded_J=excluded,
        points=points,
        bias=errors.mean(axis=0).tolist(),
        mae=abs(errors).mean(axis=0).tolist(),
        rmse=np.sqrt((errors**2).mean(axis=0)).tolist(),
        max_abs=abs(errors).max(axis=0).tolist(),
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    print(json.dumps(evaluate(parser.parse_args().folder), indent=2, allow_nan=False))
