# Experimental comparisons

Use the [tunnel environment](README.md) and run from the repository root. These commands read local files and print JSON. Use a new output folder per study. Keep raw instrument exports, corrections, calibration certificates, reduction scripts, metadata, model revision, exact commands, reports and input hashes together. Neither an interpolation benchmark nor agreement between solvers qualifies an aircraft.

## Test a project prediction

1. Before testing, freeze the model, independent test IDs, envelope, channel limits and uncertainty method. Do not use the test runs for fitting or model selection. Include repeatability, sensor calibration, mounting/tare and tunnel corrections, operating-point variation and numerical resolution, duration and domain sensitivity. If those bounds or an independent test are missing, leave validation open.
2. Select `prediction` below. Generate a blank JSON card, **not** a measured result. Fill from an independently reduced balance record. Do not change model conditions to force a match. Run a separate comparison for each operating point.

```sh
out=$(mktemp -d)
prediction=/path/to/tunnel-evidence  # or an isolated rotor prediction JSON
python backend/aero/experiment.py "$prediction" > "$out/test.json"
# Fill test.json, then:
python backend/aero/experiment.py "$prediction" "$out/test.json" > "$out/comparison.json"
```

- **Aircraft:** supply a trusted `screen_pass` tunnel archive. The comparator verifies the exterior and grid load-file hashes, recomputes means and checks the numerical screen. Compare the last fine-grid window against total forces on the vehicle (N) and right-handed moments (N m) in the same tunnel XYZ frame at `reference` (m). +X is wind direction. For powered cases include body reactions exactly once. Do not compare isolated prescribed reactions with the same data that set them. Check incidence, sideslip, controls, surface finish, support corrections, density, speed, viscosity, Reynolds and Mach numbers, disk states and model scale. Document sensor transformation and moment translation `M_new = M_old + (old - new) × F`. Validate the archive against current CAD separately.
- **Isolated rotor:** supply a JSON object with `rotor` (ID), `radius` (m), `rho` (kg/m³), `rpm`, `inflow` (signed axial m/s), `calibration_runs` (nonempty list of run IDs), and `map` in [disk format](disks.md). Compare thrust and shaft torque magnitudes, not electrical power. The map is not density-scaled. Verify the exact blade revision, test air density, hub, inflow and shaft conventions. Fixed prescribed loads are not predictive maps.
- Fill `source` with the measurement archive reference and digest, `test_run` with a unique held-out ID, `configuration_and_frame` with matching evidence and `uncertainty_basis` with the uncertainty study. Set `independent` true only after review. The program rejects a reused rotor calibration ID, mismatched card conditions and changed prediction pins. It cannot authenticate a declaration, infer physical conditions from CAD or detect all training leakage.
- For **each** channel supply `measured`, positive absolute `measurement_bound`, `prediction_bound` and `limit` in the channel units. Use comparable coverage and conservative bounds. `margin = limit - |predicted - measured| - measurement_bound - prediction_bound`. All margins must be nonnegative for `within_limits` (exit 0); `unresolved` exits 2. Invalid evidence raises an error. No allowance is inferred from the residual or increased for noisy measurements. The result applies only to that point and those observables, never automatically to the whole envelope, wake or trim.

## Public reference exercises

**Aircraft:** [NASA Common Research Model, NTF 197/103](aircraft_experiment.md). Test interpolation at twelve held-out angles or supply external predictions at the same conditions. This high-speed dataset is not a suitable validation case for incompressible Metal flow.

**Propeller:** J. B. Brandt, R. W. Deters, G. K. Ananda, O. D. Dantsker and M. S. Selig, [UIUC Propeller Database, Volume 1](https://m-selig.ae.illinois.edu/props/volume-1/propDB-volume-1.html), APC Thin Electric 10×5, accessed 2027-01-01. Download the three unmodified wind-on sweeps. SHA-256 pins are in `rotor_experiment.py`.

```sh
export UIUC_DIR=$(mktemp -d)
base=https://m-selig.ae.illinois.edu/props/volume-1/data
for file in apce_10x5_pg0820_4005.txt apce_10x5_kt0823_6005.txt apce_10x5_kt0821_5000.txt; do
  curl -fsSL "$base/$file" -o "$UIUC_DIR/$file"
done
python backend/aero/rotor_experiment.py "$UIUC_DIR" > "$UIUC_DIR/result.json"
# Also set NTF197_ZIP per aircraft_experiment.md to run both integrations.
python -m unittest discover -s backend/aero -v
```

Fit only the 4005 and 6005 RPM sweeps. With n in rev/s, use V = J n D, T = CT ρ n² D⁴ and Q = CP ρ n² D⁵/(2π). Nominal D = 0.254 m and common reference ρ = 1.225 kg/m³ cancel on conversion back to coefficients. They are not test-day measurements. Interpolate onto the union of training speed knots within shared nonnegative-load support. Use the production disk interpolator on dimensional thrust and torque at 5000 RPM, then convert back to CT and CP. Do not extrapolate, clip negative targets or reuse the withheld sweep in fitting.

14 of 17 test points are in range (J 0.145–0.519). J 0.113, 0.548 and 0.581 are outside. Both coefficients were overpredicted across that interval. This is evidence of interpolation bias with sparse RPM data, not an approved rotor map. No experimental uncertainty bounds or acceptance requirements are assumed for either public exercise. Neither tests induced velocity, installed interference or wake shape.
