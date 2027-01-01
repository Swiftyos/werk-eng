"""Run from workspace root: python3 projects/kestrel_vtol/studies/control/solve.py"""
import json
import sys
from pathlib import Path
import platform

import numpy as np
import scipy
from scipy.integrate import solve_ivp
from scipy.linalg import expm
import yaml

HERE = Path(__file__).resolve().parent
SPINE = HERE.parents[1] / 'spine.yaml'
arm = yaml.safe_load(SPINE.read_text())['root']['children'][0]['parameters']['boom_offset']
if arm['unit'] != 'mm' or arm['value'] <= 0:
    raise ValueError('Expected positive boom offset in mm')
b = arm['value'] / 1000
# Illustrative SI assumptions, not identified vehicle data. Positive roll about
# CAD -Y raises +X wing. Two rotors each side, +/- delta N around hover.
initial, delay_ms = map(float, sys.argv[1:] or (10, 45))
I, lag, reserve = 2.0, delay_ms / 1000, 3.0  # kg m², seconds, N per rotor
kp, kd = 72., 19.2  # N m/rad, N m s/rad (no-lag wn=6 rad/s, damping=0.8)
t = np.linspace(0, 3, 601)


def simulate(initial_deg, max_step):
    def rhs(_, state):
        phi, rate, delta = state
        target = np.clip(-(kp * phi + kd * rate) / (4*b), -reserve, reserve)
        return rate, 4*b*delta/I, (target-delta)/lag

    sol = solve_ivp(rhs, (0, t[-1]), (np.deg2rad(initial_deg), 0, 0),
                    t_eval=t, max_step=max_step, rtol=1e-8, atol=1e-10)
    if not sol.success or not np.isfinite(sol.y).all():
        raise RuntimeError(sol.message)
    return sol.y


# Expected: level equilibrium, small perturbations decay, no excess thrust,
# <0.001 deg change on step refinement and <1e-6 deg linear benchmark error.
small = simulate(1, .005)
A = np.array([[0, 1, 0], [0, 0, 4*b/I], [-kp/(4*b*lag), -kd/(4*b*lag), -1/lag]])
reference = np.array([expm(A*s)[0, 0] for s in t])  # 1 deg initial tilt
benchmark = max(abs(np.rad2deg(small[0]) - reference))
phi, rate, delta = simulate(initial, .0025)
roll = np.rad2deg(phi)
error = max(abs(roll - np.rad2deg(simulate(initial, .005)[0])))
if not (np.all(simulate(0, .005) == 0) and max(np.linalg.eigvals(A).real) < 0
        and benchmark < 1e-6 and error < .001 and max(abs(delta)) <= reserve+1e-8
        and roll[10] < initial and abs(roll[-1]) < .2):
    raise RuntimeError('Equilibrium, stability, numerical or response check failed')
settled = t[np.flatnonzero(abs(roll) > .2)[-1] + 1]


def plot(title, unit, data):
    return dict(title=title, x='Time (s)', y=unit,
                points=[[round(s, 3), round(y, 7)] for s, y in zip(t, data)])


metrics = [('Settling within ±0.2°', settled, 's'), ('Opposite excursion', max(0., -min(roll)), 'deg'),
           ('Peak roll rate', max(abs(np.rad2deg(rate))), 'deg/s'),
           ('Peak thrust change per rotor', max(abs(delta)), 'N'),
           ('Step refinement error', error, 'deg'), ('Linear reference error', benchmark, 'deg')]
result = dict(title='Kestrel hover · roll recovery',
              solver=f'SciPy {scipy.__version__} solve_ivp RK45 (Python {platform.python_version()}, NumPy {np.__version__}, PyYAML {yaml.__version__})',
              summary=f'From {initial:g}° at rest, simulated roll stays within ±0.2° from {settled:.3f} s through 3 s. Differential lift uses four rotors at ±{b:g} m.',
              limitations=f'Illustrative single-axis PD model. Assumed inertia 2 kg m², {delay_ms:g} ms motor lag and ±3 N per rotor around trim. No measured thrust, axis coupling, translation, wind, sensor or digital delays. Not flight validation.',
              field=dict(kind='roll', arm=b, port=[round(-v, 7) for v in delta]),
              metrics=[dict(label=k, value=v, unit=u) for k, v, u in metrics],
              plots=[plot('Roll angle', 'Roll (deg)', roll), plot('Positive-X rotor pair, each', 'Thrust change (N)', delta)],
              inputs=[str(p.relative_to(HERE.parents[3])) for p in (HERE/'solve.py', SPINE)])
(HERE/'result.json').write_text(json.dumps(result, allow_nan=False)+'\n')
