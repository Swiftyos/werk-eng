# Hover roll recovery — REVIEW, concept only

Local Kestrel concept on 76bf9c2, untracked study. From workspace root run `python3 projects/kestrel_vtol/studies/control/solve.py`. Tested with Python 3.11.5, NumPy 2.1.2, SciPy 1.13.1 and PyYAML 6.0.2. Record the two `result.json` inputs in the enclosing run's freshness manifest before rerun; until checked the evidence is unverified.

Question: can an illustrative proportional and rate feedback law arrest a +10° initial roll with zero initial rate and zero differential lift? No vehicle performance requirement exists. The ±0.2° band is a reporting convention checked every 5 ms through 3 s. The boom offset is read directly from spine.yaml; scripts/kestrel.py:77–90 shows two lift rotors on each side. Assume symmetric trim, centered CG and rigid roll about CAD −Y. Each +X rotor adds δ N and each −X rotor removes δ N, so Iφ″ = 4bδ. Requested δ = −(72φ + 19.2φ′)/(4b), in radians and SI, clipped to ±3 N before a 45 ms first-order lag. At b=0.52 m and assumed I=2 kg m² the 6.24 N m torque limit implies 3.12 rad/s² maximum acceleration. Initial command saturates, not actual thrust. No-lag small-signal settling estimate 4/(0.8×6) ≈ 0.83 s suggests order-one-second recovery, not a specification.

Numerics | Measurement in result.json | Diagnostic limit
---|---|---
RK45 max step 5 vs 2.5 ms, max angle difference | 2.80e-7 deg (rounded up) | <0.001 deg
1° unsaturated trace vs matrix exponential | 9.33e-11 deg (rounded up) | <1e-6 deg

Numerical checks pass, including equilibrium, restoring direction, linear stability and thrust bounds. The finer run settles at 0.610 s with 0.0281° opposite excursion. Physical prediction remains unverified: no measured inertia, trim reserve or motor response, flexible modes, aerodynamics, axis coupling, position/height hold, or sampled sensors and delays. Next obtain inertia and measured differential thrust response around trim and repeat over uncertainty bounds. No firmware or hardware approval; electrical, fit, manufacturing and visual gates outside this numerical study.
