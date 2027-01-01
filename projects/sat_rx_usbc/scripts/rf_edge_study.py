"""Standalone enclosed antenna study. Run with openems-python -B; paths from workspace root."""
import argparse
import json
import math
from pathlib import Path
import sys
import numpy as np
import openems_patch_sim as base
from validate_rf import pattern


def remesh(fdtd, c, info):
    # Keep the actual PEC primitive unchanged. Across its edge place 1/3 cell
    # inside and 2/3 outside the metal; grade into the coarser patch interior.
    grid = fdtd.GetCSX().GetGrid()
    ref = c['refine']
    edge = 0.84 / ref
    air = c['air_mm']
    z = c['board'][2]
    top = z + c['board'][3]
    for i, axis in enumerate('xyz'):
        anchors = set()
        for _, _, start, stop in c['housing'] + c['hardware']:
            anchors.update([start[i], stop[i]])
        lo, hi = min(anchors), max(anchors)
        if i == 2:
            anchors.update(np.linspace(z, top, 1+round(3*ref)))
        else:
            mid, size = c['patch'][i], c['patch'][2+i]
            anchors.update([0, .55, 64.45, 65, c['feed'][i]])
            for sign in (-1, 1):
                edge_at = mid + sign*size/2
                for d in (-1/3, 2/3, -1.65, 2):
                    anchors.add(edge_at + sign*edge*d)
        # Fixed 7.5 mm exterior cells, six PML cells beyond the air domain.
        for n in range(1, int(air/7.5)+7):
            anchors.update([lo-7.5*n, hi+7.5*n])
        lines = []
        pts = sorted(set(round(float(a),7) for a in anchors))
        for a, b in zip(pts, pts[1:]):
            limit = 7.5 if a < lo or b > hi else (3.5 if i < 2 and a >= 65 else 2.8/ref)
            lines.extend(np.linspace(a, b, max(1, math.ceil((b-a)/limit-1e-7)), endpoint=False))
        lines.append(pts[-1])
        grid.SetLines(axis, lines)
        spacing = np.diff(grid.GetLines(axis))
        base.require(min(spacing) > .29, 'Sliver cell')
        info['mesh_cells_min_max_mm'][axis] = [len(spacing), min(spacing), max(spacing)]
    fdtd.SetBoundaryCond(['PML_6']*6)
    info.update(boundary='PML_6 x6', edge_cell_mm=edge, mesh_rule='1/3 inside patch; 2/3 outside')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('directory', type=Path)
    p.add_argument('--solve', action='store_true')
    args = p.parse_args()
    folder = args.directory.resolve()
    c = json.loads((folder/'case.json').read_text())
    fdtd, port, nf, center, info = base.build(c)
    remesh(fdtd, c, info)
    info.update(case=c, script_sha256=base.digest(__file__), base_sha256=base.digest(base.__file__),
                python=sys.version, numpy=np.__version__)
    work = folder / ('solve' if args.solve else 'preview')
    work.mkdir()
    model = work/'model.xml'
    fdtd.Write2XML(str(model))
    info.update(model_sha256=base.digest(model))
    (work/'inputs.json').write_text(json.dumps(info, indent=2))
    print(info['mesh_cells_min_max_mm'], flush=True)
    if not args.solve:
        return
    base.require(info == json.loads((folder/'preview/inputs.json').read_text()), 'Preflight changed')
    fdtd.Run(str(work), verbose=1, dump_statistics=True, numThreads=c['threads'])
    s = base.postprocess(port, nf, str(work), center, c['enclosed'])
    for k, idx in [('target',494), ('min',int(np.argmin(s['sweep_db'])))]:
        impedance = port.uf_tot[idx] / port.if_tot[idx]
        s[k+'_ohm'] = [impedance.real, impedance.imag]
    s.update(inputs=info, enclosure_materials=c['materials'], run_id=folder.name)
    pattern(s)
    (folder/'openems-summary.json').write_text(json.dumps(s, allow_nan=False))
    print(json.dumps({k:v for k,v in s.items() if k not in ('inputs','farfield_3d','power','sweep_db','sweep_mhz','enclosure_materials')}))


if __name__ == '__main__':
    main()
