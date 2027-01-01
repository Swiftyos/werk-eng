"""NASA CRM NTF 197/103 measurement benchmark, not a flow solver. See aircraft_experiment.md."""

import argparse
import csv
import hashlib
import io
import json
import math
from pathlib import Path
from zipfile import ZipFile

SOURCE = "https://commonresearchmodel.larc.nasa.gov/wp-content/uploads/sites/7/2017/06/NTF197Data.zip"
ARCHIVE_SHA = "6f2ef0d10c4e2f1b037461f874ed7f055d39ccab6985e331e45d7146da1ca95d"
MEMBER = "ClassicalCorr/t197R103.csv"
CSV_SHA = "890e49fac4f72e7714fe00442b5dc343c2a2ece80dae809bd10e96b87d80a333"
CASE = dict(
    archive_sha256=ARCHIVE_SHA,
    member=MEMBER,
    csv_sha256=CSV_SHA,
    model="NASA CRM WBT",
    test=197,
    run=103,
    series=4,
    tail_deg=0,
    trips="off",
    S_ft2=3.011,
    c_in=7.447,
    MS_in=35.799,
    WL_in=4.805,
    convention="NTF 197 classical wall corrected WCCLC/WCCDC/WCCMC",
)
CONDITIONS = dict(
    point="POINT",
    alpha_deg="WCALPHA",
    mach="WCMACH",
    re_c_million="CREYN",
    q_psf="WCQFT",
)
COEFF = dict(CL="WCCLC", CD="WCCDC", Cm="WCCMC")


def measurements(path):
    archive = Path(path).read_bytes()
    if hashlib.sha256(archive).hexdigest() != ARCHIVE_SHA:
        raise ValueError("expected original NASA NTF197Data.zip (SHA-256 mismatch)")
    with ZipFile(io.BytesIO(archive)) as z:
        data = z.read(MEMBER)
    if hashlib.sha256(data).hexdigest() != CSV_SHA:
        raise ValueError("unexpected CRM measurement CSV")
    records = []
    for i, row in enumerate(csv.DictReader(io.StringIO(data.decode("ascii")))):
        fixed = dict(
            TEST=197, RUN=103, SERIES=4, CONFIG=3, CONFTS=0, CONFT=0, POINT=1322 + i
        )
        if any(float(row[k]) != v for k, v in fixed.items()):
            raise ValueError(f"unexpected configuration or point at row {i}")
        records.append({k: float(row[v]) for k, v in {**CONDITIONS, **COEFF}.items()})
    if len(records) != 25 or any(
        a["alpha_deg"] >= b["alpha_deg"]
        for a, b in zip(records, records[1:], strict=False)
    ):
        raise ValueError("expected one increasing 25-point sweep")
    return records


def template(held):
    return dict(
        case=CASE.copy(),
        method="",
        points=[
            {**{k: r[k] for k in CONDITIONS}, **dict.fromkeys(COEFF)} for r in held
        ],
    )


def interpolate(records):
    training = records[::2]
    result = []
    for a, target, b in zip(training[:-1], records[1::2], training[1:], strict=True):
        w = (target["alpha_deg"] - a["alpha_deg"]) / (b["alpha_deg"] - a["alpha_deg"])
        result.append({k: a[k] + w * (b[k] - a[k]) for k in COEFF})
    return result


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate JSON key")
    return obj


def external(raw, held):
    doc = json.loads(raw, object_pairs_hook=unique_object)
    if not isinstance(doc, dict) or set(doc) != {"case", "method", "points"}:
        raise ValueError("expected case, method, points")
    if not isinstance(doc["method"], str) or not doc["method"].strip():
        raise ValueError("identify prediction method and run")
    if not isinstance(doc["points"], list) or len(doc["points"]) != len(held):
        raise ValueError("expected all held-out points in order")
    expected = template(held)
    for row, ref in [
        (doc["case"], expected["case"]),
        *zip(doc["points"], expected["points"], strict=True),
    ]:
        if not isinstance(row, dict) or row.keys() != ref.keys():
            raise ValueError("wrong case or point fields")
        for k, value in row.items():
            if type(value) is bool or (ref[k] is not None and value != ref[k]):
                raise ValueError(f"mismatched {k}")
            if ref[k] is None and (
                not isinstance(value, int | float) or not math.isfinite(value)
            ):
                raise ValueError(f"expected finite {k}")
    return doc


def score(held, predicted):
    rows = []
    for r, p in zip(held, predicted, strict=True):
        delta = {k: p[k] - r[k] for k in COEFF}
        rows.append(
            dict(
                conditions={k: r[k] for k in CONDITIONS},
                measured={k: r[k] for k in COEFF},
                predicted={k: p[k] for k in COEFF},
                error=delta,
            )
        )
    metrics = {}
    for k in COEFF:
        errors = [r["error"][k] for r in rows]
        metrics[k] = dict(
            bias=sum(errors) / len(errors),
            mae=sum(map(abs, errors)) / len(errors),
            rmse=math.hypot(*errors) / math.sqrt(len(errors)),
            max_abs=max(map(abs, errors)),
        )
    return dict(metrics=metrics, points=rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--template", action="store_true")
    mode.add_argument("--predictions", type=Path)
    args = parser.parse_args()
    try:
        records = measurements(args.archive)
        held = records[1::2]
        if args.template:
            report = template(held)
        else:
            report = dict(
                source=SOURCE,
                case=CASE,
                training_points=[r["point"] for r in records[::2]],
                scope="within-run linear interpolation; not CFD validation",
                baseline=score(held, interpolate(records)),
            )
            if args.predictions:
                raw = args.predictions.read_bytes()
                doc = external(raw, held)
                report["external"] = dict(
                    method=doc["method"],
                    sha256=hashlib.sha256(raw).hexdigest(),
                    independence="unverified",
                    **score(held, doc["points"]),
                )
        print(json.dumps(report, indent=2, allow_nan=False))
    except (ValueError, OSError, OverflowError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
