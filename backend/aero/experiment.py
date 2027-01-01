"""Compare a screened tunnel archive or an isolated rotor map to a held-out test."""

import argparse
import json
import math
from pathlib import Path

import disks
import foam
from aircraft_experiment import unique_object

AIRFRAME = ("Fx_N", "Fy_N", "Fz_N", "Mx_Nm", "My_Nm", "Mz_Nm")
ROTOR = ("thrust_N", "torque_Nm")


def load(path):
    return json.loads(path.read_bytes(), object_pairs_hook=unique_object)


def number(x, positive=False):
    if type(x) not in (float, int) or not math.isfinite(x) or (positive and x <= 0):
        raise ValueError("Expected finite number" + (" > 0" if positive else ""))
    return x


def label(data, key):
    value = data[key]
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Identify {key}")
    return value.strip()


def predict(path):
    if path.is_dir():
        r, _, checked = foam.archive(path, allow_powered=True)
        if (
            r["status"] != "screen_pass"
            or len(r["comparisons"]) != len(r["grids"]) - 1
            or not all(g["passed"] for g in r["grids"] + r["comparisons"])
            or (
                r["case"].get("refinement", {}).get("check_uniform")
                and not r["uniform"]["passed"]
            )
        ):
            raise ValueError("Need a passing numerical screen")
        c = r["case"]
        conditions = {k: c[k] for k in ("speed", "rho", "nu", "reference")}
        conditions.update(
            exterior_sha256=checked[path / "exterior.npz"], disks=c.get("disks", [])
        )
        loads = dict(zip(AIRFRAME, r["grids"][-1]["means"][-1], strict=True))
        return conditions, loads, checked, []
    checked = {path: foam.digest(path)}
    d = load(path)
    if set(d) != {"rotor", "radius", "rho", "rpm", "inflow", "map", "calibration_runs"}:
        raise ValueError("Expected isolated rotor map and operating point")
    label(d, "rotor")
    for k in ("radius", "rho", "rpm"):
        number(d[k], True)
    number(d["inflow"])
    runs = d["calibration_runs"]
    if (
        not isinstance(runs, list)
        or not runs
        or not all(isinstance(x, str) and x.strip() for x in runs)
    ):
        raise ValueError("Identify calibration runs")
    _, thrust, torque = disks._loads(d, d["rpm"], d["inflow"])
    conditions = {k: d[k] for k in ("rotor", "radius", "rho", "rpm", "inflow")}
    return conditions, dict(zip(ROTOR, [thrust, torque], strict=True)), checked, runs


def template(conditions, loads, pin):
    return dict(
        prediction_sha256=pin,
        conditions=conditions,
        source="",
        test_run="",
        configuration_and_frame="",
        uncertainty_basis="",
        independent=False,
        channels={
            k: dict(
                measured=None, measurement_bound=None, prediction_bound=None, limit=None
            )
            for k in loads
        },
    )


def compare(card, expected, loads, calibration):
    if (
        set(card) != set(expected)
        or card["prediction_sha256"] != expected["prediction_sha256"]
    ):
        raise ValueError("Wrong prediction or measurement card")
    # JSON comparison also distinguishes booleans from numeric 0/1.
    if json.dumps(card["conditions"], sort_keys=True) != json.dumps(
        expected["conditions"], sort_keys=True
    ):
        raise ValueError("Mismatched test conditions")
    for key in ("source", "test_run", "configuration_and_frame", "uncertainty_basis"):
        label(card, key)
    if card["independent"] is not True or label(card, "test_run") in [
        x.strip() for x in calibration
    ]:
        raise ValueError("Require an independent held-out test")
    if set(card["channels"]) != set(loads):
        raise ValueError("Require all measured channels")
    results = {}
    for k, p in loads.items():
        row = card["channels"][k]
        if set(row) != set(expected["channels"][k]):
            raise ValueError("Wrong measurement fields")
        m = number(row["measured"])
        if k in ROTOR and m < 0:
            raise ValueError("Rotor loads are magnitudes")
        error = number(p) - m
        budget = number(row["limit"], True)
        bound = number(row["measurement_bound"], True) + number(
            row["prediction_bound"], True
        )
        margin = budget - abs(error) - bound
        results[k] = dict(
            **row, predicted=p, error=error, margin=margin, passed=margin >= 0
        )
    return dict(
        status="within_limits"
        if all(x["passed"] for x in results.values())
        else "unresolved",
        scope="Only this test point; independence, configuration and bounds require human review",
        test=card,
        results=results,
    )


def run(path, measurement=None):
    conditions, loads, checked, calibration = predict(path)
    pin = checked[path / "report.json" if path.is_dir() else path]
    expected = template(conditions, loads, pin)
    if measurement is None:
        return expected
    checked[measurement] = foam.digest(measurement)
    here = Path(__file__).resolve().parent
    checked.update(
        foam.hashes(
            here / f
            for f in (
                "experiment.py",
                "aircraft_experiment.py",
                "foam.py",
                "tunnel.py",
                "disks.py",
            )
        )
    )
    result = compare(load(measurement), expected, loads, calibration)
    inputs = {str(p): v for p, v in checked.items()}
    if foam.hashes(map(Path, inputs)) != inputs:
        raise ValueError("Experimental inputs changed during comparison")
    return dict(**result, inputs=inputs)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prediction", type=Path)
    parser.add_argument("measurement", type=Path, nargs="?")
    args = parser.parse_args()
    report = run(
        args.prediction.resolve(),
        args.measurement.resolve() if args.measurement else None,
    )
    print(json.dumps(report, indent=2, allow_nan=False))
    raise SystemExit(2 if report.get("status") == "unresolved" else 0)
