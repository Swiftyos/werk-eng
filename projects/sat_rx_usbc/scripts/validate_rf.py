"""Independent checks for sat_rx_usbc; see RF_VALIDATION.md. Standard library only."""
import argparse
import json
import math
from pathlib import Path


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def load(path):
    return json.loads(Path(path).read_text())


def quantity(section, name, unit):
    q = section[name]
    require(q['unit'] == unit and math.isfinite(q['value']), f'Expected {name} in {unit}')
    return q['value']


def budget(config):
    l, c = config['link_budget'], config['cascade']
    f = quantity(l, 'frequency', 'GHz')*1e9
    distance = quantity(l, 'distance', 'km')*1e3
    bw = quantity(c, 'bandwidth', 'MHz')*1e6
    temp = quantity(c, 'temperature', 'K')
    snr = quantity(c, 'required_snr', 'dB')
    require(f == 1694e6 and snr == 8 and min(distance, bw, temp) > 0 and c['stages'],
            'Require 1694 MHz, 8 dB SNR, positive distance, bandwidth, temperature and cascade')
    noise_factor = gain = 1.0
    for stage in c['stages']:
        require(stage['nf_db'] >= 0 and math.isfinite(stage['gain_db']), 'Invalid stage')
        noise_factor += (10**(stage['nf_db']/10)-1)/gain
        gain *= 10**(stage['gain_db']/10)
    # NF is specified at 290 K. Temperature is source noise at the cascade input.
    noise = 10*math.log10(1.380649e-20*bw*(temp + 290*(noise_factor-1)))
    sensitivity = noise + snr
    fspl = 20*math.log10(4*math.pi*distance*f/299792458)
    rx_gain = quantity(l, 'rx_gain', 'dBi')
    losses = [quantity(l, k, 'dB') for k in ('misc_loss', 'rx_loss')]
    require(min(losses) >= 0, 'Negative link loss')
    signal = (quantity(l, 'tx_power', 'dBm') + quantity(l, 'tx_gain', 'dBi')
              + rx_gain - fspl - sum(losses))
    return dict(noise_dbm=noise, sensitivity_dbm=sensitivity, received_dbm=signal,
                snr_db=signal-noise, margin_db=signal-sensitivity,
                required_realized_gain_dbi=rx_gain+ sensitivity-signal)


def pattern(summary):
    ff = summary['farfield_3d']
    require(ff['frequency_ghz'] == 1.694 and summary['target_frequency_ghz'] == 1.694,
            'Wrong frequency')
    grid = ff['gain_dbi']
    require(len(grid) == len(ff['theta_deg']) == 37 and ff['theta_deg'][0] == 0
            and all(len(row) == len(ff['phi_deg']) == 49 and all(map(math.isfinite, row)) for row in grid),
            'Invalid gain grid')
    p = ff['power']
    inc, ref, acc, rad = [p[k] for k in ('incident', 'reflected', 'accepted', 'radiated')]
    require(0 <= ref < inc and 0 < rad <= acc <= inc and math.isclose(inc-ref, acc, rel_tol=1e-6),
            'Invalid power balance')
    peak = ff['directivity_dbi'] + 10*math.log10(rad/inc)
    for actual, expected in [(max(map(max, grid)), peak), (ff['peak_gain_dbi'], peak),
                             (summary['peak_gain_dbi'], peak), (ff['radiation_efficiency'], rad/acc),
                             (summary['boresight_gain_dbi'], grid[0][0]),
                             (10**(summary['s11_target_db']/10), ref/inc)]:
        require(math.isclose(actual, expected, abs_tol=1e-7), 'Normalization mismatch')
    return grid[0][0]


def link(config, summary):
    r = budget(config)
    print(json.dumps(r, indent=2, allow_nan=False), flush=True)
    l = config['link_budget']
    require(abs(quantity(l, 'rx_sensitivity', 'dBm')-r['sensitivity_dbm']) <= 0.01,
            'Sensitivity must equal cascade input noise plus 8 dB')
    tuner = config['tuner']
    half = config['cascade']['bandwidth']['value']/2
    require(tuner['module'] and tuner['source'] and tuner['min_mhz'] <= 1694-half
            and tuner['max_mhz'] >= 1694+half and tuner['usable_bw_mhz'] >= 2*half,
            'Document tuner coverage and usable bandwidth')
    require(0 <= config['polarization_loss_db'] <= l['misc_loss']['value'],
            'Include polarization loss once within misc_loss')
    if summary:
        require(summary['enclosure_modeled'] and abs(pattern(summary)-l['rx_gain']['value']) <= 0.01,
                'Link must use enclosed +Z boresight realized gain at 1694 MHz')
        require(abs(summary['resonant_frequency_ghz']-1.694) <= .005000001
                and summary['s11_target_db'] <= -10, 'Resonance or match out of specification')
    else:
        print('Assumed +Z gain only; no antenna evidence')
    require(r['margin_db'] >= 0, 'SNR below 8 dB')


def compare(a, b, change):
    for s in (a, b):
        pattern(s)
    x, y = a['inputs'], b['inputs']
    for k in ('script_sha256', 'openEMS', 'CSXCAD', 'boundary', 'excitation_hz'):
        require(x[k] == y[k], 'Unmatched solver settings')
    u, v = x['case'].copy(), y['case'].copy()
    old, new = u.pop(change), v.pop(change)
    require(u == v and new > old and a['sweep_mhz'] == b['sweep_mhz'], 'Change only '+change)
    keys = ['resonant_frequency_ghz', 's11_target_db', 'radiation_efficiency',
            'peak_gain_dbi', 'boresight_gain_dbi']
    delta = {k:b[k]-a[k] for k in keys}
    print(json.dumps(delta, indent=2, allow_nan=False))
    if change != 'enclosed':
        for k, limit in zip(keys, (.002, 1, .02, .25, .25)):
            require(abs(delta[k]) <= limit+1e-12, 'Not converged: '+k)
    print('Numerical comparison only; independently verify decay and input freshness')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['link', 'enclosed', 'refine', 'air_mm'])
    parser.add_argument('first')
    parser.add_argument('second', nargs='?')
    args = parser.parse_args()
    try:
        if args.mode == 'link':
            link(load(args.first), load(args.second) if args.second else None)
        elif args.second:
            compare(load(args.first), load(args.second), args.mode)
        else:
            parser.error('Provide both summaries')
    except (ValueError, KeyError, TypeError, ArithmeticError, OSError) as e:
        parser.error(str(e))
