"""Initialize a new revision or check handoff structure, never engineering validity."""
import argparse
import csv
from datetime import date
from pathlib import Path

TEMPLATES = Path(__file__).resolve().parent / 'templates'
OUTPUTS = {
    "engineering-concept": [
        "brief.md"
    ],
    "engineering-requirements": [
        "requirements.csv"
    ],
    "engineering-standards": [
        "standards.csv",
        "hazards.csv"
    ],
    "engineering-architecture": [
        "architecture.md",
        "interfaces.csv"
    ],
    "engineering-sizing": [
        "sizing.md"
    ],
    "engineering-cad": [
        "cad.md"
    ],
    "engineering-electronics": [
        "electronics.md",
        "wiring.csv"
    ],
    "engineering-simulation": [
        "simulation.md"
    ],
    "engineering-drawings": [
        "drawings.csv"
    ],
    "engineering-bom": [
        "bom.csv",
        "buy.csv"
    ],
    "engineering-dfm": [
        "route.csv",
        "control-plan.csv"
    ],
    "engineering-cam": [
        "cam.csv"
    ],
    "engineering-assembly": [
        "assembly.md",
        "traveler.csv"
    ],
    "engineering-verification": [
        "tests.csv",
        "issues.csv"
    ],
    "engineering-pilot": [
        "pilot.md"
    ],
    "engineering-release": [
        "manifest.csv",
        "release.md"
    ]
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def records(path):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.reader(stream, strict=True))


def check(root):
    rows = records(root / 'progress.csv')
    require(rows and rows[0] == records(TEMPLATES / 'progress.csv')[0], 'Bad progress header')
    require(all(len(r) == 6 for r in rows[1:]), 'Expected six progress fields')
    # Older robotics revisions use the same outputs with a different prefix.
    outputs = OUTPUTS
    if len(rows) > 1 and rows[1][0].startswith('robot-'):
        outputs = {key.replace('engineering-', 'robot-'): files for key, files in OUTPUTS.items()}
    require([r[0] for r in rows[1:]] == list(outputs), 'Missing, duplicate or reordered phase')
    for phase, status, reviewer, stamp, evidence, notes in rows[1:]:
        require(status in ('DRAFT', 'BLOCKED', 'REVIEW', 'NA', 'ACCEPTED'), phase + ': invalid status')
        if status not in ('NA', 'ACCEPTED'):
            print('Next:', phase, status, notes)
            return
        require(reviewer.strip() and date.fromisoformat(stamp), phase + ': reviewer and ISO date needed')
        proof = (root / evidence).resolve()
        require(proof.is_relative_to(root) and proof.is_file() and proof.stat().st_size, phase + ': missing local review record')
        if status == 'NA':
            require(phase.partition('-')[2] not in ('requirements', 'standards', 'release') and notes.strip(), phase + ': invalid exclusion')
            continue
        for name in outputs[phase]:
            path = root / name
            template = TEMPLATES / name
            if name.endswith('.csv'):
                data = records(path)
                require(len(data) > 1 and data[0] == records(template)[0] and all(
                    len(row) == len(data[0]) and any(v.strip() for v in row) for row in data[1:]
                ), name + ': check header, data and column count')
            else:
                text = path.read_text().strip()
                require(text and text != template.read_text().strip(), name + ': empty or unchanged template')
    print('Handoff structure complete. This does not authorize production.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['init', 'check'])
    parser.add_argument('folder', type=Path)
    args = parser.parse_args()
    target = args.folder.resolve()
    try:
        if args.action == 'init':
            target.mkdir(parents=True, exist_ok=False)
            for name in ['progress.csv', *(n for names in OUTPUTS.values() for n in names)]:
                (target / name).write_bytes((TEMPLATES / name).read_bytes())
        check(target)
    except (OSError, ValueError, csv.Error) as error:
        parser.exit(1, f'Check failed: {error}\n')
