"""Generate JSON Schema artifacts from the Pydantic contracts."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .hardware.traveler import MeasurementTraveler
from .models import SolverRun, Spine
from .workshop import WorkshopProfile


def write_schemas(output_dir: Path) -> list[Path]:
    output_dir.mkdir(parents=True, exist_ok=True)
    paths = []
    contracts = (
        ("spine.schema.json", Spine),
        ("solver-run.schema.json", SolverRun),
        ("workshop.schema.json", WorkshopProfile),
        ("traveler.schema.json", MeasurementTraveler),
    )
    for name, model in contracts:
        path = output_dir / name
        path.write_text(
            json.dumps(model.model_json_schema(), indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        paths.append(path)
    return paths


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Generate engineering contract schemas"
    )
    parser.add_argument("--output-dir", type=Path, default=Path("schema"))
    args = parser.parse_args()
    for path in write_schemas(args.output_dir):
        print(path)


if __name__ == "__main__":
    main()
