"""Compile the repository's solver in an isolated temporary Cargo package."""
import csv
import sys
import json
import math
import platform
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
PROJECT = HERE.parents[1]
RUST = ROOT / 'backend/rust'
CRATES = [RUST / 'crates' / ('engbench-' + name) for name in ('aero', 'numerics')]


def save(name, obj):
    (HERE / name).write_text(json.dumps(obj, indent=2, allow_nan=False) + '\n')


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def solve(half):
    with tempfile.TemporaryDirectory() as tmp:
        pkg = Path(tmp)
        (pkg / 'src').mkdir()
        shutil.copyfile(HERE / 'main.rs', pkg / 'src/main.rs')
        # Observe the exact per-horseshoe force in a throwaway copy. Keep the
        # unmodified library as an independent reference for the totals.
        source = (CRATES[0] / 'src/aero.rs').read_text()
        for anchor, replacement in [
                ('pub struct Air {', 'pub struct Air { pub panels: Vec<V3>,'),
                ('a.f += f;', 'a.f += f; a.panels.push(f);')]:
            require(source.count(anchor) == 1, 'Review changed VLM source: ' + anchor)
            source = source.replace(anchor, replacement)
        start = source.index('#[derive(Clone, Copy, Debug)]\npub struct Patch {')
        end = source.index('\n}', start) + 2
        source = source[:start] + 'use engbench_aero::aero::Patch;' + source[end:]
        (pkg / 'src/sampled.rs').write_text(source)
        (pkg / 'Cargo.toml').write_text(
            '[package]\nname="kestrel-aero"\nversion="0.1.0"\nedition="2021"\n[dependencies]\n'
            + ''.join(f'{d.name}={{path={json.dumps(str(d))}}}\n' for d in CRATES))
        return subprocess.check_output(['cargo', 'run', '--offline', '--release', '--quiet',
                                        '--', str(half)], cwd=tmp, text=True)


spine = (PROJECT / 'spine.yaml').read_text()
span, = re.findall(r'(?m)^\s*span: *\{value: *([\d.]+), *unit: *mm\}', spine)
cad = (PROJECT / 'scripts/kestrel.py').read_text().replace(' ', '')
require(all(s in cad for s in ('f=x/(half-53)', '(sign*x,-145+53*f,z+10*f)',
                               '(330-113*f)*scale', 'half/=2')), 'Review changed CAD mapping')
half = (float(span) / 2 - 53) / 1000
area = half * (0.330 + 0.217)
ar = (2 * half)**2 / area
speed, rho = map(float, sys.argv[1:] or (20, 1.225))
q = rho * speed**2 / 2
case = dict(half_m=half, area_m2=area, density_kg_m3=rho, speed_m_s=speed,
            python=platform.python_version(), command='cargo run --offline --release --quiet -- ' + str(half),
            **{tool: subprocess.check_output([tool, '-V'], text=True).strip() for tool in ['cargo', 'rustc']})
print('Solver case:', json.dumps(case))
raw = solve(half)
sweep = ['ns,nc,deg,lattice_area_m2,lift_over_q_m2,induced_drag_over_q_m2']
fields = {}
max_error = max_asymmetry = 0.
grids = {}
for row in csv.reader(raw.splitlines()):
    sweep.append(','.join(row[:6]))
    ns, nc, deg = map(int, row[:3])
    ref, lift, drag = map(float, row[3:6])
    count = ns * nc
    require(len(row) == 6 + 2 * count, 'Unexpected panel count')
    edges = [math.sin(math.pi / 2 * i / ns) for i in range(ns + 1)]
    areas = [half * (b-a) * (.330 - .113 * (a+b)/2) / nc
             for a, b in zip(edges, edges[1:]) for _ in range(nc)]
    loads = [q * float(f) / areas[i % count] for i, f in enumerate(row[6:])]
    require(all(map(math.isfinite, loads)), 'Invalid panel load')
    left, right = loads[:count], loads[count:]
    asymmetry = max(abs(a-b) for a, b in zip(left, right))
    error = abs(2 * math.fsum(p*s for p, s in zip(right, areas)) - q * lift)
    require(asymmetry < 1e-6 and error < 1e-8, f'Panel mismatch at {ns}×{nc}, {deg}°')
    max_error, max_asymmetry = max(error, max_error), max(asymmetry, max_asymmetry)
    fields.setdefault((ns, nc), {})[deg] = right
    require(abs(ref / area - 1) < .001, 'Unexpected reference area')
    grids.setdefault((ns, nc), {})[deg] = lift / area, drag / area
(HERE / 'sweep.csv').write_text('\n'.join(sweep) + '\n')
print('Max lift error (N), mirror difference (Pa):', max_error, max_asymmetry)
require(list(grids) == [(10, 3), (20, 6), (30, 9)], 'Incomplete refinement')
expected = 2 * math.pi * ar / (ar + 2)
ideal = 1 / (math.pi * ar)
checks = []
for (ns, nc), curve in grids.items():
    require(list(curve) == list(range(-4, 7)), 'Incomplete incidence sweep')
    require(max(map(abs, curve[0])) < 1e-9, 'Nonzero flat-plate baseline')
    for angle, (cl, cd) in curve.items():
        require(not angle or (angle * cl > 0 and cd > 0), 'Force sign error')
    slope = (curve[1][0] - curve[-1][0]) / math.radians(2)
    k = curve[4][1] / curve[4][0]**2
    checks.append([ns, nc, slope, k, 100 * (slope / expected - 1), 100 * (k / ideal - 1)])
with (HERE / 'checks.csv').open('w', newline='') as stream:
    writer = csv.writer(stream, lineterminator='\n')
    writer.writerow(['ns', 'nc', 'slope_per_rad', 'k', 'slope_vs_elliptic_pct', 'k_vs_elliptic_pct'])
    writer.writerows(checks)
change = max(abs(checks[-2][i] / checks[-1][i] - 1) for i in (2, 3))
require(change < .02, 'Unconverged slope or drag factor')
require(abs(slope / expected - 1) < .10 and abs(k / ideal - 1) < .15, 'Lifting-line mismatch')
cl, cd = curve[4]
metrics = [('Projected area', area, 'm²'), ('Aspect ratio', ar, '1'), ('Lift slope', slope, 'rad⁻¹'),
           ('Lift at +4°', q * area * cl, 'N'), ('Induced drag at +4°', q * area * cd, 'N'),
           ('Max slope or k change', 100 * change, '%')]
paths = [RUST / 'Cargo.toml']
for crate in CRATES:
    paths.extend([crate / 'Cargo.toml', *sorted((crate / 'src').rglob('*.rs'))])
save('result.json', dict(
    title='Kestrel · isolated wing in cruise', solver='engbench-aero 0.1.0 · Rust vortex lattice',
    summary=f'At {speed:g} m/s and {rho:g} kg/m³, +4° from ideal zero lift gives {q*area*cl:.1f} N lift and {q*area*cd:.2f} N induced drag. Slope and drag factor changed by at most {100*change:.2f}% on refinement.',
    limitations='Uncambered main wing only. No winglets, body, tail, propwash, viscous drag, stall or trim. Not an aircraft performance prediction.',
    metrics=[dict(label=l, value=round(v, 6), unit=u) for l, v, u in metrics],
    plots=[dict(title=label, x='Incidence from zero lift (°)', y=label + ' (N)',
                points=[[a, round(q * area * forces[i], 6)] for a, forces in curve.items()])
           for i, label in enumerate(['Lift', 'Induced drag'])],
    field=dict(kind='wing', spanCount=ns, chordCount=nc, speed=speed, half=half,
               cases=[fields[ns, nc][a] for a in curve]),
    inputs=[str(path.relative_to(ROOT)) for path in paths]))
print('Numerical sanity checks passed:', metrics)
