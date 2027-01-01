"""1694 MHz single-port patch study. See RF_VALIDATION.md before running."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import numpy as np

F0 = 1694e6
FC = 650e6
UNIT = 1e-3


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def field_metrics(port, i, result, theta, phi):
    inc, ref, acc = (float(p[i]) for p in (port.P_inc, port.P_ref, port.P_acc))
    rad = float(result.Prad[0])
    directivity = float(result.Dmax[0])
    mismatch = 1 - abs(port.uf_ref[i] / port.uf_inc[i]) ** 2
    require(np.isfinite([inc, ref, acc, rad, directivity, mismatch]).all()
            and 0 <= ref < inc and 0 < rad <= acc <= inc and directivity >= 1,
            f'Invalid power/directivity: {inc=} {ref=} {acc=} {rad=} {directivity=}')
    require(np.allclose([inc - ref, inc * mismatch], acc, atol=0, rtol=1e-6),
            'Incident, reflected, S11 and accepted powers disagree')
    efficiency = rad / acc
    e = np.asarray(result.E_norm[0])
    require(e.shape == (len(theta), len(phi)) and np.isrealobj(e)
            and np.isfinite(e).all() and e.min() >= 0 and e.max() > e.min(),
            'Invalid or flat NF2FF magnitude grid')
    d_db = 10 * np.log10(directivity)
    peak = d_db + 10 * np.log10(efficiency * mismatch)
    # Only the logarithm of a field null needs a finite display convention.
    gain = peak + 20 * np.log10(np.maximum(e / e.max(), 1e-15))
    require(np.isclose(gain.max(), 10 * np.log10(directivity * rad / inc), atol=1e-8, rtol=0),
            'Peak realized gain does not close against radiated/incident power')
    return dict(power=dict(incident=inc, reflected=ref, accepted=acc, radiated=rad,
                           loss_residual=acc-rad), radiation_efficiency=efficiency,
                mismatch_factor=mismatch, directivity_dbi=d_db, peak_gain_dbi=peak,
                boresight_gain_dbi=gain[0, 0], front_to_back_db=gain[0, 0]-gain[-1, 0],
                gain_dbi=gain.tolist())


def postprocess(port, nf2ff, directory, center, enclosed):
    freqs = np.arange(1200, 2201) * 1e6
    port.CalcPort(directory, freqs, ref_impedance=50.0)
    require(np.all(np.abs(port.uf_inc) > 0), 'No incident excitation')
    gamma = np.abs(port.uf_ref / port.uf_inc)
    require(np.isfinite(gamma).all() and np.all(gamma < 1), 'Non-passive S11 sweep')
    db = 20 * np.log10(np.maximum(gamma, 1e-15))
    r = int(db.argmin())
    i = int(np.flatnonzero(freqs == F0)[0])
    lo = hi = r
    while lo and db[lo-1] <= -10:
        lo -= 1
    while hi+1 < len(db) and db[hi+1] <= -10:
        hi += 1
    theta, phi = np.linspace(0, 180, 37), np.linspace(0, 360, 49)
    result = nf2ff.CalcNF2FF(directory, F0, theta, phi, center=center)
    metrics = field_metrics(port, i, result, theta, phi)
    grid = metrics.pop('gain_dbi')
    metrics.update(solver='openEMS 3D FDTD + NF2FF (simplified)', enclosure_modeled=enclosed,
                   frequency_ghz=F0/1e9, s11_target_db=db[i], vswr_target=(1+gamma[i])/(1-gamma[i]),
                   s11_min_db=db[r], vswr_min=(1+gamma[r])/(1-gamma[r]))
    return dict(**metrics, target_frequency_ghz=F0/1e9, resonant_frequency_ghz=freqs[r]/1e9,
                bandwidth_10db_mhz=(freqs[hi]-freqs[lo])/1e6,
                sweep_mhz=(freqs/1e6).tolist(), sweep_db=db.tolist(),
                farfield_3d=dict(**metrics, theta_deg=theta.tolist(), phi_deg=phi.tolist(), gain_dbi=grid))


def build(case):
    import CSXCAD
    import openEMS
    from openEMS.physical_constants import C0, EPS0

    steps, decay, refine, air = (case[k] for k in ('steps', 'decay', 'refine', 'air_mm'))
    require(isinstance(steps, int) and steps > 0 and 0 < decay <= 1e-4 and refine >= 1
            and air >= 30 and type(case['enclosed']) is bool, 'Invalid solver controls')
    fdtd = openEMS.openEMS(NrTS=steps, EndCriteria=decay)
    fdtd.SetGaussExcite(F0, FC)
    fdtd.SetBoundaryCond(['MUR'] * 6)
    csx = CSXCAD.ContinuousStructure()
    fdtd.SetCSX(csx)
    mesh = csx.GetGrid()
    mesh.SetDeltaUnit(UNIT)
    materials = {}
    max_er = 1
    for name, spec in case['materials'].items():
        require(spec['source'], 'Record material basis or assumption')
        if spec['type'] == 'PEC':
            materials[name] = csx.AddMetal(name)
        else:
            er, loss = spec['er'], spec['tan_d']
            require(spec['type'] == 'dielectric' and er >= 1 and loss >= 0, 'Invalid dielectric')
            max_er = max(max_er, er)
            materials[name] = csx.AddMaterial(name, epsilon=er, kappa=2*np.pi*F0*EPS0*er*loss)

    # All dimensions in CAD mm. Keep even the omitted enclosure's mesh in the bare case.
    w, h, z, t = case['board']
    x, y, length, width = case['patch']
    fx, fy = case['feed']
    top = z + t
    require(t > 0 and 0 < x-length/2 < fx < x+length/2 < w
            and 0 < y-width/2 < fy < y+width/2 < h, 'Patch/feed outside board')
    require(case['materials']['substrate']['type'] == 'dielectric'
            and case['materials']['copper']['type'] == 'PEC' and case['housing'], 'Missing stack/housing')
    lines = [{fx}, {fy}, set(np.linspace(z, top, 1+int(np.ceil(3*refine))))]

    def box(material, priority, start, stop, enabled=True):
        require(material in materials and len(start) == len(stop) == 3 and
                all(a <= b for a, b in zip(start, stop)), 'Invalid primitive')
        for axis, a, b in zip(lines, start, stop):
            axis.update([a, b])
        if enabled:
            materials[material].AddBox(priority=priority, start=start, stop=stop)

    box('substrate', 8, [0, 0, z], [w, h, top])
    inset = case.get('ground_inset_mm', 0.0)
    require(0 <= inset < min(fx, fy, w-fx, h-fy), 'Invalid ground inset')
    box('copper', 12, [inset, inset, z], [w-inset, h-inset, z])
    box('copper', 12, [x-length/2, y-width/2, top], [x+length/2, y+width/2, top])
    for primitive in case['hardware']:
        box(*primitive)
    for primitive in case['housing']:
        box(*primitive, enabled=case['enclosed'])

    lower, upper = [], []
    spacing = C0 / (F0+FC) / UNIT / (14 * refine)
    stats = {}
    for axis, values in zip('xyz', lines):
        a, b = min(values), max(values)
        lower.append(a-15)
        upper.append(b+15)
        values.update([a-air, a-15, b+15, b+air])
        # Resolve dielectric wavelength plus local refinement on both sides of patch edges.
        for left, right in zip(sorted(values), sorted(values)[1:]):
            limit = spacing if left < a or right > b else min(3/refine, spacing/np.sqrt(max_er))
            values.update(np.linspace(left, right, 1+int(np.ceil((right-left)/limit))))
        mesh.AddLine(axis, sorted(set(round(float(v), 7) for v in values)))
        mesh.SmoothMeshLines(axis, spacing, 1.35)
        grid = mesh.GetLines(axis)
        stats[axis] = [len(grid)-1, float(np.diff(grid).min()), float(np.diff(grid).max())]
    port = fdtd.AddLumpedPort(port_nr=1, R=50.0, start=[fx, fy, z], stop=[fx, fy, top],
                              p_dir='z', excite=1.0, priority=20)
    nf2ff = fdtd.CreateNF2FFBox(start=lower, stop=upper, frequency=[F0])
    info = dict(openEMS=openEMS.__version__, CSXCAD=CSXCAD.__version__, mesh_cells_min_max_mm=stats,
                boundary='MUR x6', excitation_hz=[F0, FC], nf2ff_mm=[lower, upper])
    return fdtd, port, nf2ff, [x*UNIT, y*UNIT, top*UNIT], info


def main():
    if not os.getenv('SAT_RF_CASE'):
        raise SystemExit('Set SAT_RF_CASE to reviewed case JSON; no legacy geometry fallback')
    case = json.loads(Path(os.environ['SAT_RF_CASE']).read_text())
    require(not Path('openems-summary.json').exists(), 'Use a fresh stage directory')
    fdtd, port, nf2ff, center, info = build(case)
    directory = Path.cwd() / 'openems_fdtd'
    directory.mkdir()
    xml = directory / 'model.xml'
    fdtd.Write2XML(str(xml))
    info.update(case=case, model_sha256=digest(xml), script_sha256=digest(__file__),
                run_dir=str(Path.cwd()), convergence='unverified: inspect decay log and compare runs')
    (directory / 'inputs.json').write_text(json.dumps(info, indent=2, allow_nan=False))
    print(json.dumps(info), flush=True)
    if not os.getenv('SAT_RF_SOLVE'):
        print('XML only. Review geometry and sign off the model hash before solve.')
        return
    require(os.environ['SAT_RF_SOLVE'] == info['model_sha256'], 'Model differs from reviewed XML')
    fdtd.Run(str(directory), verbose=1, dump_statistics=True, numThreads=case.get('threads', 0))
    summary = postprocess(port, nf2ff, str(directory), center, case['enclosed'])
    summary.update(inputs=info, enclosure_materials=case['materials'])
    Path('openems-summary.json').write_text(json.dumps(summary, indent=2, allow_nan=False)+'\n')
    print(json.dumps({k:v for k,v in summary.items() if k not in ('farfield_3d','sweep_db','sweep_mhz')}))


if __name__ == '__main__':
    main()
