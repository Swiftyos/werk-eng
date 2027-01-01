"""Read-only KiCad triage. Keep both JSON reports even when findings exist."""
import argparse
from collections import Counter
import json
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('board', type=Path)
    board = parser.parse_args().board.resolve()
    schematic = board.with_suffix('.kicad_sch')
    if board.suffix != '.kicad_pcb' or not all(p.is_file() for p in (board, schematic)):
        parser.error('Expected a board and matching schematic')
    out = Path(tempfile.mkdtemp(prefix='kicad-review-'))
    print('Evidence:', out)
    findings = False
    for kind, check, source, options in [
        ('sch', 'erc', schematic, []),
        ('pcb', 'drc', board, ['--refill-zones', '--all-track-errors', '--schematic-parity']),
    ]:
        report = out / (check + '.json')
        command = ['kicad-cli', kind, check, '--severity-all', '--format', 'json',
                   *options, '-o', str(report), str(source)]
        with (out / (check + '.log')).open('w') as log:
            subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, check=True)
        data = json.loads(report.read_text())
        print(check, data['kicad_version'], 'ignored:', ', '.join(x['key'] for x in data['ignored_checks']))
        if kind == 'sch':
            if not data['sheets']:
                raise ValueError('No schematic sheets')
            groups = {'erc': [v for sheet in data['sheets'] for v in sheet['violations']]}
        else:
            groups = {key: data[key] for key in ('violations', 'unconnected_items', 'schematic_parity')}
        for key, rows in groups.items():
            counts = Counter((v['severity'], v['type']) for v in rows)
            print(key, len(rows), dict(counts))
            findings |= bool(rows)
    return int(findings)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, subprocess.CalledProcessError, ValueError, KeyError, TypeError) as error:
        print('Incomplete check:', error, file=sys.stderr)
        sys.exit(2)
