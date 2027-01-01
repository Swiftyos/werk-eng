"""From root: backend/.venv/bin/python projects/sat_rx_usbc/scripts/power_check.py
Rev C external C-C lead and interface board screens. No proprietary SDR model.
"""
import math
import json
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import yaml
from eng_core.adapters import wiring_harness_adapter as wiring
from eng_core.adapters.base import AdapterContext
from eng_core.models import Spine

PROJECT = Path(__file__).resolve().parents[1].relative_to(Path.cwd())
E = PROJECT / 'electronics'
CHECK = Path('.agents/skills/design-review/scripts/check_inputs.py')


def require(condition, label):
    if not condition:
        raise ValueError(label)


U = PROJECT / 'usb_interface'
PCB = U / 'usb_interface.kicad_pcb'
NET = U / 'usb_interface.net'


def mapping(h):
    expected = {'/CC1': 'J1.A5 R1.1', '/CC2': 'J1.B5 R2.1',
                '/VBUS': 'J1.A4 J1.A9 J1.B4 J1.B9 J2.1 U1.5',
                '/GND': 'J1.A1 J1.A12 J1.B1 J1.B12 J1.SH J2.4 J2.SH R1.2 R2.2 U1.2',
                '/USB_D+': 'J1.A6 J1.B6 J2.3 U1.3 U1.4', '/USB_D-': 'J1.A7 J1.B7 J2.2 U1.1 U1.6',
                'unconnected-(J1-SBU1-PadA8)': 'J1.A8', 'unconnected-(J1-SBU2-PadB8)': 'J1.B8'}
    endpoints = {pin: name for name, pins in expected.items() for pin in pins.split()}
    # Read KiCad 10 formatted files, fail closed on layout or naming changes.
    exported = {}
    for net in NET.read_text().split('(nets')[-1].split('(net\n')[1:]:
        name = re.search(r'\(name "([^"]+)"', net)[1]
        for ref, pin in re.findall(r'\(ref "(\w+)"\)\s+\(pin "(\w+)"', net):
            exported[ref + '.' + pin] = name
    require(exported == endpoints, 'export pin map')
    pads = {}
    squares = 0
    vias = 0
    for block in PCB.read_text().split('\n\t('):
        if block.startswith('footprint '):
            ref = re.search(r'property "Reference" "(\w+)"', block)[1]
            if ref in ('R1', 'R2'):
                require('property "Value" "5.1k 1%"' in block, ref)
            for pad in block.split('\n\t\t(pad "')[1:]:
                number = pad.split('"')[0]
                if number:
                    key = ref + '.' + number
                    pads[key] = re.search(r'\(net "([^"]+)"', pad)[1]
                    require(pads[key] == endpoints[key], key)
        elif '(net "/VBUS")' in block:
            if block.startswith('segment\n'):
                start, end = [list(map(float, pair.split())) for pair in
                              re.findall(r'\((?:start|end) ([^)]+)\)', block)]
                squares += math.dist(start, end) / float(re.search(r'\(width ([^)]+)', block)[1])
            elif block.startswith('via\n'):
                vias += 1
    require(pads == exported and vias == 4, 'board pins or VBUS via count')
    # Deliberately add all branches in series for a trace-only screen at nominal 35 um.
    # Not a bound on finished copper, plating, joint or spreading resistance.
    rho = 1.68e-8 * (1 + .00393 * (h['study']['copper_c'] - 20))
    trace = squares * rho / 35e-6
    require(0 < trace <= h['study']['pcb_vbus_ohm'], 'VBUS allocation')
    pins = ['VBUS', 'A7', 'A6', 'GND', 'SH', 'A5']
    labels = ['VBUS', 'DM', 'DP', 'GND', 'SHIELD', 'CC']
    require(sorted((w['from'], w['to'], w['net']) for w in h['wires']) ==
            sorted(('HOST.' + p, 'DEVICE.' + p, n) for p, n in zip(pins, labels)), 'CC cable')
    for key in ['HOST', 'DEVICE']:
        c = h['connectors'][key]
        require(c['pins'] == pins and c['pinlabels'] == labels, key)
    j = h['interface']
    require(j['rd_to_ground'] == {'A5': 'R1', 'B5': 'R2'} and j['rd_ohm'] == 5100 and
            j['tolerance_pct'] == 1 and j['open'] == ['A8', 'B8'], 'Rd/SBU')
    flips = {}
    for host in 'AB':
        for device in 'AB':
            for side in (host, device):
                m = j['receptacle_map_each_end']['normal' if side == 'A' else 'flipped']
                require(m == dict(cc=side+'5', dp=side+'6', dm=side+'7'), side)
                for group in ['VBUS', 'GND']:
                    require(len(j[group]) == len(set(j[group])) == 4 and
                            all(pads['J1.' + p] == '/' + group and p != 'SH' for p in j[group]), group)
            flips[host + device] = [host+'5', device+'5', j['rd_to_ground'][device+'5']]
    require(h['coax']['paths'] == {'SMA.center': 'probe.patch', 'SMA.body': 'probe.ground'}, 'RF')
    return dict(through_CC_host_J1_Rd=flips, checked_pin_nets=len(pads),
                vbus_all_segment_squares=squares, trace_only_ohm=trace, vbus_vias=vias)


def rows(log):
    return [list(map(float, line.split()[1:])) for line in log.splitlines()
            if re.match(r'^\d+\s+[-+0-9.]+e[+-]\d+', line)]


def main():
    run = PROJECT / 'evidence' / datetime.now(timezone.utc).strftime('power-%Y%m%dT%H%M%S%fZ')
    run.mkdir(parents=True)
    source = E / 'harness.yaml'
    h = yaml.safe_load(source.read_text())
    spec = h['study']
    decks = {'dc': E / 'sat_rx_power_dc.cir', 'ac': E / 'sat_rx_usbc.cir'}
    prefix = decks['ac'].read_text().split('\n.ac ')[0]
    for step in ['10n', '5n']:
        deck = run / f'step-{step}.cir'
        deck.write_text(prefix + f'\n.tran {step} 95u 0 {step}\n.print tran v(device) i(Vhost)\n.end\n')
        decks[step] = deck
    commands = {name: ['ngspice', '-n', '-b', str(deck)] for name, deck in decks.items()}
    config = {'wiring_harness': {'harness': 'electronics/harness.yaml',
                                 'conductor_temp_c': spec['copper_c'], 'max_voltage_drop_pct': 5}}
    case = run / 'case.json'
    case.write_text(json.dumps(dict(run=str(run), commands=commands, config=config,
                                   python=sys.version, yaml=yaml.__version__,
                                   adapter=wiring.WiringHarnessAdapter.version,
                                   ngspice=subprocess.check_output(['ngspice', '-v'], text=True)), indent=2))
    manifest = run / 'inputs.json'
    check = [sys.executable, CHECK, 'check', manifest]
    inputs = [source, PCB, NET, U / 'usb_interface.kicad_sch', *decks.values(), case, CHECK, Path(__file__).resolve().relative_to(Path.cwd()),
              Path(wiring.__file__).resolve().relative_to(Path.cwd())]
    subprocess.run([sys.executable, CHECK, 'record', manifest, *inputs], check=True)
    # Cable solver checks wire ratings; board and export checks are separate.
    context = AdapterContext(PROJECT.resolve(), run.resolve(),
                             Spine(project={'name': 'power'}, root={'id': 'cc_link', 'kind': 'assembly'}),
                             parameters=config)
    result = wiring.WiringHarnessAdapter().run(context)
    for name, cmd in commands.items():
        with (run / f'{name}.log').open('w') as log:
            subprocess.run(cmd, stdout=log, stderr=subprocess.STDOUT, check=True)
    subprocess.run(check, check=True)
    board = mapping(h)
    report = json.loads((run / 'harness-report.json').read_text())
    require(result.metrics['harness_errors'].value == 0, 'harness solver')
    power = [w for w in report['wires'] if w['label'] in ('VBUS', 'GND')]
    require(len(power) == 2 and all(w['current_a'] == 0.5 and w['resistance_ohm'] <=
            spec['per_leg_wire_max_ohm'] for w in power), 'wire allowance')
    wire, c, a = (spec[k] for k in ('per_leg_wire_max_ohm', 'type_c_group_max_ohm', 'type_a_group_max_ohm'))
    cable = 2 * wire + 4 * c
    require(abs(cable - spec['mated_cable_loop_max_ohm']) < 1e-9, 'mated C-C assembly')
    parts = dict(Rmac=c, Rmacg=c, Rj1=c, Rj1g=c, Rcable=wire, Rcableg=wire,
                 Rj2=a, Rj2g=a, Rboard=spec['pcb_vbus_ohm'], Rplane=spec['pcb_ground_ohm'])
    for deck in decks.values():
        values = {p[0]: float(p[3][:-1])/1000 for line in deck.read_text().splitlines()
                  if (p := line.split()) and p[0] in parts and p[3].endswith('m')}
        require(values == parts, f'wrong resistance allocation in {deck}')
    loop = sum(parts.values())
    data = {}
    for name in decks:
        text = (run / f'{name}.log').read_text()
        require(not re.search('warning|error|failed', text, re.I), name)
        data[name] = rows(text)
    dc = data['dc']
    require(len(dc) == 33, 'DC sweep')
    for i, (load, host, device, source_i) in enumerate(dc):
        require(abs(load - i % 11 * .05) < 1e-7 and host == 4.75 + .25 * (i // 11)
                and abs(load + source_i) < 1e-6 and abs(host - loop * load - device) < 1e-6
                and device >= spec['provisional_device_floor_v'], 'DC balance')
    ac = data['ac']
    require(len(ac) == 401, 'AC sweep')
    for f, magnitude in ac:
        jw = 2j * 3.141592653589793 * f
        z = .05 + 1 / (jw * 4.7e-6)
        require(abs(magnitude - abs(z / (z + loop + jw * 500e-9))) < 1e-5, 'AC magnitude')
    steps = []
    for key in ['10n', '5n']:
        t, v, current = zip(*data[key])
        k = min(range(len(t)), key=lambda i: abs(t[i] - 54e-6))
        require(t[-1] == 95e-6 and abs(v[k] - (4.75 - loop * .5)) < .001 and abs(current[k] + .5) < .001
                and min(v) >= spec['provisional_device_floor_v'] and -min(current) <= spec['required_group_rating_a'], key)
        steps.append([min(v), max(v), -min(current)])
    require(all(abs(a-b) < .001 for a, b in zip(*steps)), 'time refinement V/A')
    out = dict(run=run.name, scope='Rev C attached VBUS assumptions; not USB compliance or SDR verification', board=board,
               harness_errors=0, logical_flips=4, wire_loop_ohm=sum(w['resistance_ohm'] for w in power),
               budget_loop_ohm=loop, qualified_mated_cable_ohm=cable,
               original_contacts_with_new_wire_drop_v=round((loop + 4 * (.030 - c)) * .5, 6),
               acceptance='Conditional only: Kelvin-test both rails at temperature, after wear and in all flips. No measured contacts.', drop_target_v=spec['loop_drop_limit_v'],
               drop_target_status='pass' if loop * .5 <= spec['loop_drop_limit_v'] else 'fail',
               max_loop_for_target_at_500mA_ohm=spec['loop_drop_limit_v'] / .5,
               provisional_floor_v=spec['provisional_device_floor_v'], dc_points=len(dc), min_dc_v=min(r[2] for r in dc),
               max_drop_v=round(max(r[1]-r[2] for r in dc), 6), ac_Hz_V_per_V=ac[::100],
               step_10ns_5ns_minV_maxV_peakA=steps,
               caution='Ideal host after attach; RLC peak is not a grant. No current limiting, reverse blocking or CC monitoring on board. Verify source sag, contact ratings, actual device floor, inrush, suspend and descriptor current. Hold for any target miss.')
    (run / 'summary.json').write_text(json.dumps(out, indent=2) + '\n')
    print(out)


if __name__ == '__main__':
    main()
