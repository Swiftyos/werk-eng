"""Rev D offline az/el trajectory and gravity screen. No motor I/O.

ENU axes, X east, Y north. Mechanical az zero = south, positive toward east.
Samples are line-of-sight vectors, not geographic satellite coordinates.
"""
import csv
import json
import math
from pathlib import Path
import sys

import numpy as np

import sat_rx_ku as cad


def plan(times, enu, rates=(10., 2.), accelerations=(3., 1.)):
    """Reject whole passes with a discontinuity or violation; never clamp an axis."""
    times = np.asarray(times, dtype=float)
    v = np.asarray(enu, dtype=float)
    if (times.ndim != 1 or len(times) < 3 or v.shape != (len(times), 3)
            or not np.isfinite(times).all() or not np.isfinite(v).all()
            or np.any(np.diff(times) <= 0) or np.any(np.linalg.norm(v, axis=1) == 0)):
        raise ValueError('bad samples')
    east, north, up = v.T
    az = np.degrees(np.arctan2(east, -north))
    el = np.degrees(np.arctan2(up, np.hypot(east, north)))
    if el.min() < 30-1e-8 or el.max() > 85+1e-8:
        raise ValueError('elevation outside 30..85')
    if max(abs(az)) > 170 or max(abs(np.diff(az))) >= 180:
        raise ValueError('azimuth cable limit or wrap')
    angles = np.column_stack((az, el))
    dt = np.diff(times)
    velocity = np.diff(angles, axis=0)/dt[:, None]
    acceleration = np.diff(velocity, axis=0)*2/(dt[1:]+dt[:-1])[:, None]
    vmax = abs(velocity).max(axis=0)
    amax = abs(acceleration).max(axis=0)
    if np.any(vmax > rates) or np.any(amax > accelerations):
        raise ValueError('axis dynamics exceeded')
    a, e = np.radians(angles.T)
    boresight = np.column_stack((np.sin(a)*np.cos(e), -np.cos(a)*np.cos(e), np.sin(e)))
    assert np.allclose(boresight, v / np.linalg.norm(v, axis=1)[:, None], atol=1e-10, rtol=0)
    return angles, dict(max_deg_s=vmax.tolist(), max_deg_s2=amax.tolist(),
                        peak_elevation_deg=float(el.max()))


def arc(cross_track_km):
    # Circular great-circle test pass over spherical, non-rotating Earth.
    t = np.arange(-1350, 1351)/10
    r = 6371 + 550
    u = t * 7.6/r
    b = cross_track_km/6371
    v = np.column_stack((r*np.sin(u), -r*np.sin(b)*np.cos(u), r*np.cos(b)*np.cos(u)-6371))
    visible = v[:, 2] >= np.linalg.norm(v, axis=1)*.5
    return t[visible], v[visible]


def gravity(geo):
    # Geometry is local, not rotated to the nominal display pose. Nominal solid
    # aluminium reflector and cradle, steel trunnions; assumed feed assembly mass.
    cad.optics(**{k: geo[k] for k in ('f','offset','radius','thick','pivot','horn_r')})
    feed = {'horn_flare': .12, 'PLL_LNB': .45, 'F_jack_envelope': .02}
    masses, moments = {}, []
    for name,(solid, _, stage) in cad.parts.items():
        assert stage == 'tilt'
        density = 7850 if 'trunnion' in name else 2700
        kg = feed.get(name, density*solid.Volume()*1e-9)
        masses[name] = kg
        moments.append(kg*(np.array(solid.Center().toTuple())-geo['pivot_local'])/1000)
    mass = sum(masses.values())
    cg = sum(moments)/mass
    sweep = np.arange(30.,85.01,.1)
    torque = 9.80665*mass*(cg[1]*np.sin(np.radians(sweep))-cg[2]*np.cos(np.radians(sweep)))
    i = np.argmax(abs(torque))
    return dict(mass_kg=mass, pieces_kg=masses, cg_relative_m=cg.tolist(),
                max_abs_gravity_Nm=float(abs(torque[i])), elevation_deg=float(sweep[i]))


if __name__ == '__main__':
    out = Path(sys.argv[1])
    interface = json.loads((cad.CHECK/'inspection.json').read_text())['interface_mm']
    assert interface['pivot_world'] == [0,0,cad.H]
    results = {'gravity': gravity(interface), 'passes': {}}
    for cross in [0, 50, 150, 300, -150]:
        t, v = arc(cross)
        try:
            angles, metrics = plan(t, v)
        except ValueError as exc:
            assert cross in (0, -150)
            results['passes'][cross] = {'rejected': str(exc)}
            continue
        assert cross not in (0, -150)
        results['passes'][cross] = metrics
        with (out/f'arc_{cross}.csv').open('x', newline='') as stream:
            writer = csv.writer(stream)
            writer.writerow(['seconds','az_deg','el_deg','rx_mechanical_deg'])
            for s,(az,el) in zip(t, angles):
                writer.writerow([s,az,el,90-el])
    print(results)
    (out/'motion.json').write_text(json.dumps(results, indent=2, allow_nan=False))
