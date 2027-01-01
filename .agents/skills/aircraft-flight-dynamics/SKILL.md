---
name: aircraft-flight-dynamics
description: Evaluate aircraft or VTOL flight mechanics, trim, CG, inertia, stability, actuator allocation, flight control, hover, transition and simulation credibility. Use when asked whether an aircraft can fly or a controller works.
---

# Flight dynamics and control evidence

Start with the requested decision. A scalar recovery trace tests one feedback loop. A viewer animation tests presentation. Neither demonstrates flight. Use `aircraft-design` for integration, `aircraft-aerodynamics` for load provenance and `design-review` for status and freshness.

## 1. Establish the plant before tuning

- Freeze configuration and units. Record body axes, inertial frame, positive rotations, quaternion ordering, gravity, wind-relative velocity, sensor frame, actuator signs, moments and time base. Write the transformation from CAD and tunnel coordinates; verify known basis vectors, right-handedness and asymmetric landmarks. Never infer signs from a camera view.
- Build a part ledger with mass, position, local inertia, orientation, source and uncertainty for each loading case. Include wiring, mounts, payload and batteries. Use CG = Σ(mᵢrᵢ)/Σmᵢ. Rotate each inertia into body axes and add mᵢ[(dᵢ·dᵢ)I − dᵢdᵢᵀ] about CG. Check matrix symmetry, positive principal moments, triangle inequalities and units. Bound forward/aft and lateral CG. Do not integrate solid styling envelopes as material. Compare to measured mass, balance and inertia when available.
- Record each rotor position, thrust axis, spin, reaction torque, voltage/RPM/airspeed maps, current, speed limit, slew, lag and uncertainty. Use motor–ESC–prop data for the actual combination. Include control-surface hinge axes, travel, rate, deadband and effectiveness with dynamic pressure. Bound bus sag, continuous/peak power, thermal derating and reserve over the mission.
- Require forces and moments over relevant angle of attack, sideslip, rates, speed, controls and rotor state. Shift moments via M_CG = M_ref + (r_ref − r_CG) × F. Check normalization using span for roll/yaw and chord for pitch. Handle near-zero speed without dividing by airspeed. Flag extrapolation, stall, slipstream and ground-effect gaps. A single steady case cannot supply a stability derivative set.

## 2. Check feasibility before time histories

1. At hover, compare available thrust with weight, then solve **force and moment balance together** at each CG and voltage corner. A total thrust surplus does not guarantee pitch or yaw authority. Check constrained allocation with nonnegative rotor thrust, torque, actuator limits and spare authority in both directions. Check rank and conditioning after consistent scaling. Credit failure tolerance only if feasible with that failure.
2. At cruise, solve for attitude, controls and propulsion at the target speed, climb and load factor. Check trim residuals in N and N·m, stall margin, saturation, available power and energy reserve. In turns or accelerated states include the required accelerations, not zero acceleration by default.
3. For VTOL, map hover → conversion → cruise and reverse. Sweep intermediate airspeeds, thrust split, tilt if present, wing download and changing control effectiveness. Look for authority gaps, power peaks, sink, stall and infeasible reverse transitions. A feasible endpoint pair does not prove a feasible corridor.
4. Record bounds and residual limits before solving. Re-evaluate independently at the returned solution. If limits or data are unknown, report sensitivity or a blocked decision rather than declaring trim.

## 3. Test dynamics in increasing scope

- Minimal checks: fixed equilibrium, ballistic gravity, isolated force and moment signs, symmetric cancellation, torque-free conservation and small-perturbation analytical agreement. Test both command signs, saturation recovery and time-step halving. Match a narrower model in its valid limit. Keep benchmark results separate.
- For aircraft-level claims propagate position, velocity, orientation and body rates with full rigid-body coupling, including ω × Iω, consistent gravity and normalized attitude. Model actuator states, controller sampling, sensor noise/bias, delays, filtering and estimator behavior at the fidelity needed. Do not inject commanded forces as achieved forces.
- Linearize around feasible trims and verify perturbation size sensitivity. Inspect dimensional modes, damping, time constants and control authority, excluding known kinematic integrators from stability claims with explanation. Compare open and closed loop. Check coupled nonlinear responses, saturation duration, anti-windup, mode handoff and robustness to delays and mass/aero uncertainty.
- Predeclare a scenario matrix: nominal and extreme loading, voltage sag, gusts, crosswind, command steps, forward/reverse transition, sensor or link loss and actuator faults as applicable. Record seeds, initial state, limits, tracking errors, rates, altitude excursion, control margins, currents, temperatures and failed cases. Plot commanded versus achieved states and flag clipped intervals. Avoid a single aggregate score that hides a failed axis.

## 4. Hand off without overstating evidence

Save the input ledger, model revision, units, trim residuals, linearization, time series, controller version, scenario table and limitations. Separate software simulation, controller/software-in-loop, hardware-in-loop, measured propulsion/bench correlation and independent flight-test review. Reopen affected cases after changes to geometry, payload, hardware, gains or timing. Missing validation, unresolved hazards or an untested flight mode block readiness. No simulation constitutes flight authorization.

**Local negative example:** `projects/kestrel_vtol/studies/control/solve.py` takes its arm from CAD but assumes inertia, motor lag and differential thrust reserve. Its state is roll, roll rate and a thrust increment. Compare its small-angle response with the linear model as a unit test only. It lacks absolute hover thrust, vehicle translation, pitch, yaw, airspeed and transition. Do not infer trim, real gains or a six-degree-of-freedom response from the plotted roll recovery.
