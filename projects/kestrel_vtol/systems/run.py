"""Kestrel S1. Python standard library, ngspice and nec2c on PATH."""
import argparse
import json
import math
from pathlib import Path
import re
import subprocess
import sys


SOURCE = Path(__file__).resolve()
LOADS = {'autopilot': .6, 'gnss': .12, 'rx': .10, 'camera': .8}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def prepare(out, volts, amps, freq, distance):
    versions = [sys.version]
    for tool in ('ngspice', 'nec2c'):
        versions.append(subprocess.check_output([tool, '-v'], stderr=subprocess.STDOUT, text=True))
    (out/'case.txt').write_text(f'S1 {volts} V {amps} A/ESC {freq} MHz {distance} m\n' + '\n'.join(versions))
    lines = ['Kestrel DC distribution', '.options reltol=1e-8', f'Vpack pack 0 {volts}',
             'Rpack pack bus 0.025', 'Vcmd cmd 0 0', 'Vbuck ideal 0 5', 'Rout ideal rail .04',
             'Binput bus 0 I=.005-5*i(Vbuck)/(.9*max(v(bus),1))']
    for i in range(1, 6):
        lines += [f'R{i} bus esc{i} .012', f'B{i} esc{i} 0 I=v(cmd)']
    for name, load in LOADS.items():
        lines += [f'R{name} rail {name} .08', f'I{name} {name} 0 {load}']
    lines += ['.control', 'set wr_singlescale', 'set wr_vecnames', 'set numdgt=14']
    for name, sweep in [('sweep', '2 25 1'), ('selected', f'{amps} {amps} 1')]:
        lines += [f'dc Vcmd {sweep}', f'wrdata {name}.dat i(Vpack) v(bus) v(esc1) v(esc2) v(esc3) v(esc4) v(esc5) v(rail) v(autopilot) v(gnss) v(rx) v(camera)']
    (out/'power.cir').write_text('\n'.join(lines + ['quit', '.endc', '.end', '']))
    for name, n, fr in [('band', 41, '17 0 0 2400 5'), ('fine', 41, f'1 0 0 {freq} 0'), ('coarse', 21, f'1 0 0 {freq} 0')]:
        (out/f'{name}.nec').write_text(f'''CM Kestrel S1 vertical PEC dipole, metres
CE
GW 1 {n} 0 0 -0.0295 0 0 0.0295 0.00015
GE 0
FR 0 {fr}
EX 0 1 {n//2+1} 0 1 0
RP 0 37 1 1000 0 0 5 0
EN
''')


def execute(out, name, *command):
    with (out/f'{name}.log').open('w') as log:
        subprocess.run(command, cwd=out, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=20)


def result(title, solver, summary, limitations, metrics, plots):
    return dict(title='Kestrel · '+title, solver=solver, summary=summary, limitations=limitations,
                metrics=[dict(label=k, value=round(v, 6), unit=u) for k, v, u in metrics],
                plots=[dict(title=t, x=x, y=y, points=[[a, round(b, 6)] for a, b in points]) for t, x, y, points in plots],
                inputs=[str(SOURCE.relative_to(SOURCE.parents[3]))])


def power(out, volts, amps):
    execute(out, 'power', 'ngspice', '-n', '-b', 'power.cir')

    def read(name):
        return [list(map(float, line.split())) for line in (out/f'{name}.dat').read_text().splitlines()[1:]]

    sweep = read('sweep')
    selected, = read('selected')
    require([row[0] for row in sweep] == list(range(2, 26)) and abs(selected[0]-amps) < 1e-8, 'Incomplete DC sweep')
    load = sum(LOADS.values())
    errors = []
    for a, current, bus, *nodes in sweep + [selected]:
        b = volts - .025*(5*a+.005)
        expected = (b + math.sqrt(b*b-4*.025*5*load/.9))/2
        rail = 5-.04*load
        ref = [expected] + [expected-.012*a]*5 + [rail] + [rail-.08*i for i in LOADS.values()]
        loss = .025*current**2 + .012*5*a*a + .005*bus + 5*load*(1/.9-1) + .04*load**2 + .08*sum(i*i for i in LOADS.values())
        useful = a*sum(nodes[:5]) + sum(i*v for i, v in zip(LOADS.values(), nodes[6:]))
        errors.append((max(abs(v-w) for v, w in zip([bus]+nodes, ref, strict=True)),
                       abs(current+5*a+.005+5*load/(.9*bus)), abs(volts*current+useful+loss)))
    worst = list(map(max, zip(*errors)))
    require(all(x < limit for x, limit in zip(worst, [.001, .001, .01])), 'DC balance')
    _, current, bus, esc = selected[:4]
    return result('Power distribution', 'ngspice · DC operating points',
        f'12S at {volts:g} V open circuit, five simultaneous {amps:g} A ESCs. Assumed 25 mΩ pack and trunk, 12 mΩ per branch. 5 V buck supplies {load:g} A at assumed 90% conversion efficiency plus 5 mA bias.',
        'Steady loads only. Ideal regulated source with 40 mΩ output and 80 mΩ per device. No switching, dropout, thermal limits, SOC or surge model. Verify wiring, load steps and brownout limits on hardware.',
        [('Source current', -current, 'A'), ('Source power', -current*volts, 'W'), ('Bus', bus, 'V'), ('Each ESC', esc, 'V'),
         ('Pack + trunk loss', .025*current**2, 'W'), ('Five branch losses', .06*amps**2, 'W'), ('Buck rail', selected[8], 'V')]
        + [(k.upper(), v, 'V') for k, v in zip(LOADS, selected[9:])]
        + [('Headroom over assumed 4.75 V', min(selected[9:])-4.75, 'V'), ('Worst power residual', worst[2]*1000, 'mW')],
        [('ESC supply', 'Per ESC (A)', 'Voltage (V)', [(r[0], r[3]) for r in sweep]),
         ('Distribution losses including pack', 'Per ESC (A)', 'Loss (W)', [(r[0], .025*r[1]**2+.06*r[0]**2) for r in sweep])])


def antenna(out, name):
    execute(out, name, 'nec2c', f'-i{name}.nec', f'-o{name}.out')
    text = (out/f'{name}.out').read_text()
    rows = []
    for section in text.split('ANTENNA INPUT PARAMETERS')[1:]:
        data = section.splitlines()[3].split()
        z = complex(*map(float, data[6:8]))
        pin, prad = [float(re.search(key+r'\s*=\s*(\S+)', section)[1]) for key in ['INPUT POWER', 'RADIATED POWER']]
        require(z.real > 0 and pin == prad > 0, 'PEC power balance')
        pattern = section.split('RADIATION PATTERNS')[1].splitlines()[5:42]
        cut = [(float(p[0]), float(p[4])) for p in map(str.split, pattern)]
        require([t for t, _ in cut] == list(range(0, 181, 5)) and cut[18][1] == max(g for _, g in cut)
                and abs(cut[18][1]-2.15) < .2 and cut[0][1] < -30, 'Dipole pattern')
        rows.append((z, cut))
    return rows


def rf(out, freq, distance):
    band = antenna(out, 'band')
    (z, cut), = antenna(out, 'fine')
    (coarse, other), = antenna(out, 'coarse')
    dz, dg = abs(coarse-z), abs(cut[18][1]-other[18][1])
    require(len(band) == 17 and dz < 2 and dg < .05, 'NEC refinement or sweep')

    def s11(impedance):
        return 20*math.log10(abs((impedance-50)/(impedance+50)))

    def loss(m):
        return 20*math.log10(4*math.pi*m*freq*1e6/299792458)

    require(abs(loss(distance)-32.45-20*math.log10(freq*distance/1000)) < .01, 'FSPL units')
    mismatch = 10*math.log10(1-10**(s11(z)/10))
    gain = cut[18][1]+mismatch
    sensitivity = -174+60+6+10  # 1 MHz, 6 dB NF, 10 dB required SNR
    received = 20+gain-2-loss(distance)
    margin = received-sensitivity
    return result('Control link', 'nec2c · method of moments + Friis',
        f'{freq:g} MHz, {distance:g} m broadside. Vertical 59 mm perfect conductor, radius 0.15 mm, 50 Ω reference. Assumed ground EIRP 20 dBm, 2 dB receive feed loss. Sensitivity: 1 MHz bandwidth, 6 dB NF, 10 dB required SNR.',
        'Free space, aligned polarization. Not installed performance or guaranteed range. No airframe, balun, multipath, interference or fading. Pattern nulls plotted at −40 dBi floor. Verify installed match and packet loss versus attitude.',
        [('Resistance', z.real, 'Ω'), ('Reactance', z.imag, 'Ω'), ('S11', s11(z), 'dB'), ('Realized broadside', gain, 'dBi'),
         ('Path loss', loss(distance), 'dB'), ('Received', received, 'dBm'), ('Sensitivity', sensitivity, 'dBm'),
         ('Link margin', margin, 'dB'), ('With 10 dB extra loss', margin-10, 'dB'), ('Mesh ΔZ', dz, 'Ω'), ('Mesh Δgain', dg, 'dB')],
        [('Feed match', 'Frequency (MHz)', 'S11 (dB)', [(2400+5*i, s11(v)) for i, (v, _) in enumerate(band)]),
         ('Realized gain · vertical cut', 'Angle from +Z (°)', 'Gain (dBi)', [(t, max(-40, g+mismatch)) for t, g in cut]),
         ('Free-space margin', 'Range (m)', 'Margin (dB)', [(m, margin+loss(distance)-loss(m)) for m in range(10, 2001, 10)])])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('OUTPUT_DIR', type=Path)
    for key, default in [('BATTERY_V', 44.4), ('ESC_A', 10), ('FREQ_MHZ', 2440), ('RANGE_M', 500)]:
        parser.add_argument(key, type=float, nargs='?', default=default)
    args = parser.parse_args()
    out = args.OUTPUT_DIR
    v, a, f, d = args.BATTERY_V, args.ESC_A, args.FREQ_MHZ, args.RANGE_M
    if not (out.is_absolute() and out.is_dir() and 40 <= v <= 50.4 and 2 <= a <= 25 and 2400 <= f <= 2480 and 10 <= d <= 2000):
        parser.error('Expected existing absolute directory, 40–50.4 V, 2–25 A, 2400–2480 MHz, 10–2000 m')
    prepare(out, v, a, f, d)
    for name, data in [('electronics', power(out, v, a)), ('rf', rf(out, f, d))]:
        (out/f'{name}.json').write_text(json.dumps(data, allow_nan=False, indent=2)+'\n')
