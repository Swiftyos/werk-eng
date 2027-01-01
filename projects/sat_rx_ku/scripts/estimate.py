"""Rev D conditional Ku link screen. Run in backend/.venv; no live RF data."""
import json
import math
import sys
from pathlib import Path
import numpy as np
from eng_core.adapters.rf_network_adapter import compute_friis_link_budget, compute_receiver_cascade


def db(x):
    return 10 * math.log10(x)


def q(x, unit):
    return dict(value=x, unit=unit)


# All values are scenario assumptions, not measurements or a satellite EIRP specification.
RF, LO, BW = 11350, 9750, 1  # MHz
assert 10700 <= RF < 11700 and 950 < RF-LO < 1750 and abs(RF-LO-1600)+BW/2 < 10
stages = [('PLL LNB conversion', 60, .8), ('RG6', -3, 3), ('Injector, DC block and transformer', -2, 2),
          ('1600 MHz 20 MHz preselector', -3, 3), ('Fixed pad', -20, 20), ('NESDR estimate', 12, 4.5)]
cascade = dict(stages=[dict(name=n, gain_db=g, nf_db=f) for n,g,f in stages], bandwidth=q(BW,'MHz'),
               temperature=q(290,'K'), required_snr=q(-6,'dB'))
lam = 299792458/(RF*1e6)
# Independent Friis check, reference plane at LNB input including feed efficiency in aperture.
gain, factor = 1., 1.
for _,g,f in stages:
    factor += (10**(f/10)-1)/gain
    gain *= 10**(g/10)
noise = db(1.380649e-23*290*BW*1e6*factor)+30


def link(diameter, elevation, error, eirp, extra=0):
    radius = 6371
    z = radius*math.sin(math.radians(elevation))
    distance = math.sqrt(z*z+550*(2*radius+550))-z
    aperture = .60*math.pi*(diameter/2)**2
    hpbw = 70*lam/diameter
    assert error <= .6*hpbw  # local quadratic pointing approximation only
    loss = 3.01 + 2 + extra + 12*(error/hpbw)**2
    cfg = dict(frequency=q(RF/1000,'GHz'), distance=q(distance,'km'), tx_power=q(eirp+30,'dBm'),
               tx_gain=q(0,'dBi'), rx_gain=q(db(4*math.pi*aperture/lam**2),'dBi'), rx_loss=q(0,'dB'),
               misc_loss=q(loss,'dB'), rx_sensitivity=q(noise-6,'dBm'))
    result = compute_friis_link_budget(cfg)
    rx = result['received_power_dbm']
    chain = compute_receiver_cascade(cascade,rx)
    direct = eirp+30+db(aperture/(4*math.pi*(distance*1000)**2))-loss
    assert abs(direct-rx)<.001 and abs(chain['output_snr_db']-(direct-noise))<.001
    return dict(diameter_m=diameter, elevation_deg=elevation, error_deg=error, eirp_dbw_per_mhz=eirp,
                extra_fade_db=extra, hpbw_deg=hpbw, range_km=distance, required_eirp_for_6db_headroom= eirp-chain['output_snr_db'],
                **result, **chain), dict(link_budget=cfg, cascade=cascade, backend='auto')


def detect(on_power, reference_power):
    return on_power/reference_power > 10**(.5/10)


def trials(snr, drift, rng):
    # Exact average-power statistics of independent complex Gaussian samples, not recorded IQ.
    # 10 ms at 1 MHz, conservatively assume 5000 independent samples per window.
    n = 5000
    signal = 0 if snr is None else 10**(snr/10)
    on = rng.gamma(n, (1+signal)*10**(drift/10)/n, 100000)
    off = rng.gamma(n, 1/n, len(on))
    return dict(snr_db=snr, drift_db=drift, positives=int(detect(on,off).sum()), trials=len(on))


if __name__ == '__main__':
    out = Path(sys.argv[1])
    base, config = link(1.2,30,.4,0)
    sweep = [link(d,e,p,s,f)[0] for d in (.6,.9,1.2) for e in (30,60,90) for p in (0,.4,.8)
             for s in (-10,-5,0,5) for f in (0,5)]
    rng = np.random.default_rng(20270101)
    tests = [trials(s,t,rng) for s,t in [(None,.1),(None,.5),(-6,-.1),(-6,-.5),(-10,-.1)]]
    result = dict(base=base, sweep=sweep, detection=tests, numpy=np.__version__, python=sys.version)
    for name,data in [('case',config),('results',result)]:
        with (out/(name+'.json')).open('x') as file:
            json.dump(data,file,indent=2,allow_nan=False)
    print(base, tests, len(sweep))
