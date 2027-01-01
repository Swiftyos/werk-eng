"""From root: backend/.venv/bin/python -B projects/kestrel_vtol/studies/heat/run.py
Python 3.12.9, CalculiX 2.24. Steady conduction in an equivalent lift drive and a separate ESC strap benchmark.
"""
import json
import sys
from math import pi
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from eng_core.adapters import calculix_adapter as adapter

HERE = Path(__file__).resolve().parent
L, W, H = 30, 25, 3  # mm, assumed rectangular aluminum bridge
K = 0.167  # assumed W/mm/K (6061-like)
ambient, film = map(float, sys.argv[1:] or (35, 40))
SINK = ambient + 273.15
POWER = 10  # W assumed lift controller loss (2% of 500 W)
R = L / (K * W * H)  # K/W; expect about 24 K rise at 10 W
TOL = 0.001  # K, DAT rounding allowance for analytic and mesh comparisons


def mesh(n):
    lines = ['*NODE, NSET=NALL']
    for i in range(n + 1):
        for j, (y, z) in enumerate([(0, 0), (W, 0), (W, H), (0, H)], 1):
            lines.append(f'{4*i+j}, {i*L/n}, {y}, {z}')
    lines.append('*ELEMENT, TYPE=C3D8, ELSET=EALL')
    for i in range(n):
        nodes = [4*i+j for j in (1, 5, 6, 2, 4, 8, 7, 3)]
        lines.append(', '.join(map(str, [i+1, *nodes])))
    lines.extend(['*NSET, NSET=FIXED', '1,2,3,4', '*NSET, NSET=LOADED',
                  ','.join(str(4*n+j) for j in range(1, 5))])
    return '\n'.join(lines) + '\n'


def solve(n, power):
    deck = adapter.generate_calculix_inp(
        analysis_type='thermal', youngs_modulus_mpa=69000, poissons_ratio=0.33,
        density_tonne_mm3=2.7e-9, thermal_conductivity_w_mm_k=K, load_force_n=0,
        ambient_temp_k=SINK, heat_flux_w_mm2=power/(W*H), num_modes=0,
        length_mm=L, width_mm=W, height_mm=H, mesh_include='mesh.inp')
    # Explicit steady-state pseudo-time avoids ccx's missing-step warning.
    deck = deck.replace('STEADY STATE\n', 'STEADY STATE\n1.,1.\n')
    with TemporaryDirectory(dir=HERE) as tmp:
        d = Path(tmp)
        (d/'mesh.inp').write_text(mesh(n))
        (d/'strap.inp').write_text(deck)
        run = subprocess.run(['ccx', 'strap'], cwd=d, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, timeout=30)
        if run.returncode or 'Job finished' not in run.stdout or '*WARNING' in run.stdout:
            raise RuntimeError(run.stdout)
        dat = (d/'strap.dat').read_text()
    temps = adapter.parse_calculix_dat(dat)
    rows = [s.split() for s in dat.splitlines() if len(s.split()) == 2 and s.split()[0].isdigit()]
    nodes = {int(i): float(t) for i, t in rows}
    if set(nodes) != set(range(1, 4*(n+1)+1)):
        raise ValueError(dat)
    err = max(abs(t - SINK - power * R * ((i-1)//4)/n) for i, t in nodes.items())
    peak = temps['max_temperature_k']
    if not (err <= TOL and peak == max(nodes.values())):
        raise ValueError((err, dat))
    return peak, err, [round(nodes[4*i+1]-273.15, 5) for i in range(n+1)]


cases = {p: solve(12, p) for p in (0, 5, POWER, 15, 20)}
coarse, _, _ = solve(1, POWER)
peak = cases[POWER][0]
delta = abs(peak - coarse)
if delta > TOL:
    raise ValueError(delta)

# Unfold into a constant 10 x 10 mm bar. Preserve each physical kA or
# prescribed conductance; the air and joint elements are resistors only.
# scripts/kestrel.py: bell Ø44 x 24, shaft Ø14, base Ø48 x 8, pod
# 54 x 84 x 52, tube Ø32/27 at y = -455/+475 relative to wing.
CAD = HERE.parents[1]/'scripts/kestrel.py'
AIR_G = film * pi * .044 * .024  # W/K: assumed forced film on lateral area
JOINT_R = 0.5  # K/W lumped bearing and mount contact assumption
# name, axial mm, kA (W mm/K), coarse elements; steel core, Al elsewhere
PATH = [('air', 10, AIR_G*10, 1),
        ('bell', 24, .045*pi*7**2, 3),
        ('joint', 10, 10/JOINT_R, 1),
        ('base', 8, K*pi*24**2, 1),
        ('pod', 26, K*250, 3),  # assumed effective web area, mm²
        ('boom', 465, K*pi*(16**2-13.5**2), 48)]
SERIES = sum(length/ka for _, length, ka, _ in PATH[1:])
DRIVE_R = 1/(AIR_G + 1/SERIES)  # ~5.3 K/W including air shunt


def drive(power, refine):
    lines = ['*NODE, NSET=NALL']
    spans = {}
    x = end = 0
    for name, length, ka, count in PATH:
        start = end
        end += count*refine
        spans[name] = (start, end)
        for i in range(start if not start else start+1, end+1):
            pos = x + length*(i-start)/(end-start)
            for j, (y, z) in enumerate([(0, 0), (10, 0), (10, 10), (0, 10)], 1):
                lines.append(f'{4*i+j},{pos:.10f},{y},{z}')
        x += length
    for name, length, ka, _ in PATH:
        lines.append(f'*ELEMENT, TYPE=C3D8, ELSET={name}')
        for i in range(*spans[name]):
            nodes = [4*i+j for j in (1, 5, 6, 2, 4, 8, 7, 3)]
            lines.append(','.join(map(str, [i+1, *nodes])))
        lines.extend([f'*MATERIAL, NAME={name}', '*CONDUCTIVITY', f'{ka/100:.12g}',
                      f'*SOLID SECTION, ELSET={name}, MATERIAL={name}'])
    lines.extend(['*NSET, NSET=COLD', '1,2,3,4',
                  ','.join(str(4*end+j) for j in range(1, 5)),
                  '*INITIAL CONDITIONS, TYPE=TEMPERATURE', f'NALL,{SINK}',
                  '*STEP', '*HEAT TRANSFER, STEADY STATE', '1.,1.',
                  '*BOUNDARY', f'COLD,11,11,{SINK}', '*CFLUX'])
    hot = spans['bell'][0]
    lines.extend(f'{4*hot+j},11,{power/4}' for j in range(1, 5))
    lines.extend(['*NODE PRINT, NSET=NALL', 'NT', '*END STEP'])
    with TemporaryDirectory(dir=HERE) as tmp:
        d = Path(tmp)
        (d/'drive.inp').write_text('\n'.join(lines)+'\n')
        run = subprocess.run(['ccx', 'drive'], cwd=d, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, timeout=30)
        if run.returncode or 'Job finished' not in run.stdout or '*WARNING' in run.stdout:
            raise RuntimeError(run.stdout)
        dat = (d/'drive.dat').read_text()
    rows = [s.split() for s in dat.splitlines() if len(s.split()) == 2 and s.split()[0].isdigit()]
    nodes = {int(i): float(t) for i, t in rows}
    if set(nodes) != set(range(1, 4*(end+1)+1)):
        raise ValueError(dat)
    t = [nodes[4*i+1] for i in range(end+1)]
    q = power*DRIVE_R/SERIES
    expected = [SINK]
    for name, length, ka, count in PATH:
        step = (power-q if name == 'air' else -q)*length/ka/(count*refine)
        for _ in range(count*refine):
            expected.append(expected[-1]+step)
    err = max(abs(v-expected[(i-1)//4]) for i, v in nodes.items())
    # Reconstruct end flows from computed nodal drops. DAT rounds to 0.0001 K.
    wing = (t[spans['boom'][0]]-t[-1])*PATH[-1][2]/465
    imbalance = abs(power-wing-AIR_G*(t[hot]-t[0]))
    if not (err <= TOL and imbalance < .0001 and t[hot:] == sorted(t[hot:], reverse=True)):
        raise ValueError((power, err, imbalance))
    profiles = {name: [round(v-273.15, 5) for v in t[a:b+1]]
                for name, (a, b) in spans.items() if name in ('bell', 'pod', 'boom')}
    return profiles, err, imbalance, t


runs = [drive(p, 2) for p in cases]
profiles = [r[0] for r in runs]
reference = drive(POWER, 1)[3]
refined = runs[list(cases).index(POWER)][3]
mesh_delta = max(abs(v-refined[2*i]) for i, v in enumerate(reference))
if mesh_delta > TOL:
    raise ValueError(mesh_delta)
hot = profiles[list(cases).index(POWER)]['bell'][0]
result = dict(
    title='Kestrel • Lift drive conduction', solver='CalculiX 2.24 • steady heat transfer',
    summary=f'At 10 W per drive, the model predicts {hot:.1f} °C at the bell top and {profiles[2]["pod"][0]:.1f} °C at the pod top. Air and wing are held at {ambient:g} °C. All four stations use one equivalent path.',
    limitations=f'1D equivalent sections, not CAD solids. Assumed loss at bell top, lumped air cooling ({film:g} W/m²K on bell side area), stationary Ø14 mm steel shaft path (45 W/mK), 0.5 K/W contact, aluminum base, pod web (250 mm²) and hollow boom (465 mm mean reach; 167 W/mK). No rotating interface physics, winding hotspots, transient duty or distributed cooling. Measure losses, contacts and sink temperatures before assessing limits.',
    field=dict(kind='drive', cases=profiles, axes=dict(bell=[.390, .366], pod=[.358, .332], boom=[-.455, .475])),
    metrics=[dict(label=label, value=round(v, 6), unit=u) for label, v, u in [
        ('Bell top at 10 W', hot, '°C'), ('Drive thermal resistance', DRIVE_R, 'K/W'),
        ('57 vs 114 elements at 10 W', mesh_delta, 'K'),
        ('Max nodal error vs network', max(r[1] for r in runs), 'K'),
        ('Max heat imbalance', max(r[2] for r in runs), 'W')]],
    plots=[dict(title='Steady bell top vs drive loss', x='Loss per drive (W)', y='Temperature (°C)',
                points=[[p, profile['bell'][0]] for p, profile in zip(cases, profiles)])],
    inputs=[str(Path(f).resolve().relative_to(Path.cwd())) for f in (__file__, adapter.__file__, CAD)])
(HERE/'result.json').write_text(json.dumps(result, indent=2, ensure_ascii=False, allow_nan=False)+'\n')
