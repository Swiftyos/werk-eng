# Prescribed actuator disks

`disks.prepare(disks, mask, origin, dx, reference, rho, dt, speed)` uses only NumPy and Python. `mask[z,y,x]` is true for solid cells; an all-false mask is valid. `origin` is the **lower corner**, not the first cell centre. All vectors are right-handed tunnel XYZ; positions and `dx` in metres, `rho` in kg/m³, `dt` in seconds, `speed` in m/s along +X (including zero). An empty list gives no rows and zero reaction.

## Input list (synthetic example, not performance data)

```json
[
  {"center":[0,0,0], "axis":[1,0,0], "radius":0.05, "spin":1, "rpm":1500,
   "source":"synthetic packing test only",
   "fixed":{"thrust":0.01, "torque":0.0001}}
]
```

Use **exactly one** of `fixed` (constant prescribed loads, independent of wind) or `map`. To exercise interpolation replace the `fixed` property above with:

```json
"map": {
  "rpm": [1000, 3000], "inflow": [0, 6, 8],
  "thrust": [[2, 1, 0], [6, 3, 2]],
  "torque": [[0.02, 0.01, 0.01], [0.06, 0.05, 0.04]]
}
```

- `axis` points **along force on air**, is normalized internally and may be oblique. `spin` is +1 or −1 by the right-hand rule about that axis for torque on air. `rpm` is a positive magnitude. Thrust (N) and shaft torque (N·m) are nonnegative magnitudes. No windmilling model.
- Both map axes strictly increase with at least two entries. Rows index RPM, columns signed axial inflow `speed * unit_axis.x` (m/s). Bilinear interpolation includes endpoints and rejects extrapolation. No local wake feedback, induced-inflow correction, crossflow correction or density rescaling. Hover needs a map covering zero or a fixed operating point.
- Required nonblank `source`: identify the test, propeller, density, revision and data location, or explicitly label assumptions. The code does not authenticate measurements or check installed applicability. Remove stationary blade geometry, not surrounding hardware.

## Discrete model and checks

Uniform axial loading and tangential force proportional to radius on a full disk. Equal-angle mid-radius rings with annular area weights `w` give point force `w * (T a + spin Q (a × r) / sum(w |r|²))`, where `a` is the unit axis and `r` the point offset. Symmetry gives zero net swirl force and pure shaft torque. Trilinear scatter to cell centres preserves total force and first moments before float32 rounding. Contributions sharing a cell are added, including across disks. Physical rotor interference is not checked. Radius must span at least two cells; projected disk edges need 1.5 cells to domain faces. A solid receiving any positive weight rejects the disk rather than redistributing load. These are minimum numerical guards, not a resolution study or geometric clearance guarantee.

Returns `(rows, reaction, stats)`:

- Contiguous little-endian float32 `N × 4` rows. Read word zero **as uint32 bits**, not a numeric cast: `x+1+(nx+2)*(y+1+(ny+2)*(z+1))`. Remaining words are XYZ lattice momentum increments **on air per step**, cell force times `dt²/(rho dx⁴)`. Apply once per step. Check `stats.peak_increment` (largest vector norm) and actual lattice velocities for stability.
- `reaction` is the analytic **body** sum `[Fx,Fy,Fz,Mx,My,Mz]` in N and N·m: `F = -T a`, `M = (center-reference) × F - spin Q a`. Add once to body loads from walls; do not count the same rotor twice.
- `stats` contains `cells`, `peak_increment` and ordered `disks` records including evaluated operating points and individual body reactions.

Run `python -m unittest discover -s backend/aero -p test_disks.py -v` from the repository root. Reconstructed loads must match opposite body loads within `2e-8 + 2e-7 * abs(component)` in component SI units for the test cases. This checks packing and conservation, not solver coupling, convergence, wake fidelity or physical calibration.

## Running a powered tunnel

Add the array above under the top-level `disks` key in a [tunnel case](README.md). Keep the stationary airframe in the model but remove the driven blades, avoid disk–solid intersections and include sufficient space for all deposition stencils. Use one record per rotor. Use measured maps for the actual propeller, voltage and operating conditions; a source string records provenance, not calibration. The projected external inflow selects the operating point once. The resulting flow interacts with the walls and other wakes, but no controller, motor transient, local induced-velocity feedback, blade geometry or electrical model is simulated.

The finest GPU grid applies the exact equilibrium difference for each sparse kick once per step. `loads.csv` is total body load. In `solution.npz`, `wall_loads` excludes the constant `disk_reaction`. Check convergence of both wall and total loads to avoid hiding drift. Positive X drag is not required for a powered case. Monitor the peak speed, velocity field, model resolution and distance to boundaries. Neither the incremental forcing guard nor a final snapshot bounds every transient. The far-field wall correction does not model a rotor wake outside the domain.

For zero external wind set `speed` to 0 and give positive `startup` seconds before the three averaging windows. Use nonzero thrust. Hover saves gauge `pressure_pa` instead of undefined Cp. The flux diagnostic uses the sum of ideal disk flow scales sqrt(T A / (2 rho)) rather than zero inlet flow. At zero wind all six external faces supply ambient rest populations. The +X outlet extrapolation and damping apply only with forward wind. These finite boundaries can still disturb a wake. Test larger domains and orientations independently. Reduced-model checks are not flight loads or rotor performance validation.
