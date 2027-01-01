"""Record or check explicit solver inputs from the workspace root."""

import argparse
import hashlib
import json
from pathlib import Path
import sys


def fingerprint(name):
    path = Path(name)
    if path.is_absolute() or '..' in path.parts or not path.resolve().is_relative_to(Path.cwd()):
        raise ValueError(f'Expected workspace-relative input: {name}')
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['record', 'check'])
    parser.add_argument('manifest', type=Path)
    parser.add_argument('inputs', nargs='*')
    args = parser.parse_args()
    if args.mode == 'record':
        if not args.inputs:
            parser.error('Supply at least one input file')
        hashes = {name: fingerprint(name) for name in args.inputs}
        with args.manifest.open('x') as out:
            json.dump(hashes, out, sort_keys=True, indent=2)
            out.write('\n')
        print(f'Recorded {len(hashes)} inputs: {args.manifest}')
        return 0

    if args.inputs:
        parser.error('Check reads its inputs from the manifest')
    hashes = json.loads(args.manifest.read_text())
    if not isinstance(hashes, dict) or not hashes:
        raise ValueError('Expected a nonempty input manifest')
    stale = False
    for name, expected in hashes.items():
        if not isinstance(expected, str) or len(expected) != 64 or any(c not in '0123456789abcdef' for c in expected):
            raise ValueError(f'Invalid digest for {name}')
        try:
            if fingerprint(name) == expected:
                continue
            print(f'STALE: changed {name}')
        except FileNotFoundError:
            print(f'STALE: missing {name}')
        stale = True
    if not stale:
        print(f'Matched {len(hashes)} recorded inputs')
    return int(stale)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, OSError) as error:
        print(f'UNVERIFIED: {error}', file=sys.stderr)
        sys.exit(2)
