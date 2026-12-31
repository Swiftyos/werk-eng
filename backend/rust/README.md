# Eng-bench native Rust adapters

This workspace preserves Aura-Lab's Rust engine as product-independent shared
crates, thin adapter processes, and explicitly non-compiled quarantine. It does
not contain the old monolithic `bench-engine` as a build target.

## Layout

- `adapters/<adapter>/`: one crate and binary per authoritative
  `capability.json`. All 22 public adapters use functional IDs for directory,
  crate, and binary names. The workspace declares 28 capabilities: the previous 23
  plus `geometric_dfm`/`brep_dfm`, `feature_based_dfm`/`feature_recognition`,
  `fdm_dfm`/`slicer_dry_run`, `pcb_dfm`/`pcb_preflight`, and
  `materials`/`material_lookup`, and `standard_parts`/`standard_part_import`. These six capabilities and their manifests are
  `not_ready`; the crates contain no ported native evaluation algorithms.
- `adapters/<adapter>/src/lib.rs`: a facade linking each public adapter
  crate to its ported domain solvers where present. The four DFM crates and the
  materials crate expose only `not_ready` boundaries. Capabilities remain separately gated.
- `crates/engbench-adapter`: process arguments, structured errors, output
  validation, and JSON file I/O.
- `crates/engbench-numerics`: math, symmetric eigensolvers, and complex numbers.
- `crates/engbench-opt`: moving-asymptote and CMA-ES optimization.
- `crates/engbench-dynamics`: rigid-body motion, walking, and sensing.
- `crates/engbench-aero`: aerodynamic and Euler solvers.
- `crates/engbench-lbm`: the D3Q19 fluid solver and owned physical-unit boundary.
- `crates/engbench-gpu`: WGSL/Metal shader and buffer generation only, not GPU execution.
- `crates/engbench-geometry`: mesh, contact, disassembly, and placement.
- `crates/engbench-hydraulics`: pipe-network solution.
- `crates/engbench-structures`: frames, continuum structures, vibration, and design.
- `crates/engbench-field`: coupled field, contact, pressure, and topology routines.
- `crates/engbench-em`: wires, waves, signals, and power-stage routines.
- `quarantine/auralab-engine/`: read-only upstream reference source and old bridges.
- `../examples/auralab-shop/`: product-owned reach/room code and the legacy ABI,
  deliberately outside common crates.
- `LICENSE`, `PROVENANCE.md`, and `REFERENCES.md`: license, source/data
  provenance, and scientific citations.

The existing generic solver cores have been ported into the shared crates, with
their known-answer tests moved alongside them. The four new DFM adapter crates are
unimplemented `not_ready` boundaries and do not port DFM algorithms. The old
monolith and C ABI are not build targets. Public `not_ready` status means that a
native solver port, safe adapter-specific JSON boundary, or required downstream
comparison is incomplete; it does not imply that existing solver source was left
unorganized. Only `cfd/lbm_wind_tunnel` is a `candidate`. GPU shader generation is
compiled and tested, but `gpu_lbm_wind_tunnel` remains `not_ready` because host
execution is not implemented. Localized SIMD remains only in the fluid solver; the
legacy global `UnsafeCell`/unsafe-`Sync` ABI is excluded.

## Build and verify

Run from this `rust/` directory:

```sh
cargo fmt --all -- --check
cargo test --workspace --all-targets
cargo clippy --workspace --all-targets -- -D warnings
cargo build --workspace
```

Clippy keeps `-D warnings` for the adapter and execution boundaries. Ten ported
solver crates opt into the explicit style allowances in `Cargo.toml` so their
indexed equations, literature constants, and intentional partial-order/NaN
checks remain unchanged. This is not a blanket `clippy::all` allowance;
unlisted lints, including `never_loop`, remain denied.

The tests include the ported domain known-answer suites, physical/lattice
conversion identities, invalid-input rejection, uniform-flow preservation, and
real CFD-adapter process tests. The complete fluid literature suite is long.
These tests establish solver-core behavior only; they are not downstream
comparative evidence.

## Process CLI contract

Every binary supports:

```text
BINARY --version
BINARY manifest
BINARY run --capability NAME --input INPUT.json --output OUTPUT.json
```

`manifest` prints that adapter's authoritative `capability.json`. Input has
exactly this top-level shape:

```json
{
  "capability": "lbm_wind_tunnel",
  "parameters": {},
  "spine": {}
}
```

`parameters` and `spine` must be objects, and the two capability fields must
match. The current LBM slice executes `parameters.solid` directly; `spine` is
validated but not yet mapped to voxel geometry.

Success writes the output file (and creates its parent directory):

```json
{
  "metrics": {
    "metric_name": { "value": 0.0, "unit": "N" }
  },
  "artifacts": [
    {
      "path": "relative/to/run-directory.ext",
      "media_type": "...",
      "role": "..."
    }
  ],
  "metadata": {}
}
```

Metric values must be finite numbers. Artifact paths must be relative to the
output file's run directory and cannot contain parent traversal. The current
LBM slice returns six force/coefficient metrics and no artifacts. Failures emit
one structured JSON object to stderr, write no success output, and exit nonzero:
`2` for usage/input/manifest errors, `3` for `not_ready`, and `1` for I/O,
numerical, or internal failures.

## Status and evidence

- **`not_ready`** is the default. The native handler is not called; the process
  returns a structured `not_ready` error and never invents metrics.
- **`candidate`** means the native CLI boundary and its tests actually work.
  It is callable for downstream evaluation, but is not comparative evidence and
  is not evidence-enabled. Output metadata always records
  `"comparative_evidence": null`.
- **Evidence-enabled** is computed by the Python public-adapter router, not by
  this CLI or a manifest flag. It requires current comparison evidence pinning
  the manifest/source, canonical case, and exact executable, with every declared
  metric strictly better than the downstream result. No evidence files are
  included and no capability is enabled in this change.

Only `cfd/lbm_wind_tunnel` is `candidate`. The CFD top-level status and
`gpu_lbm_wind_tunnel` remain `not_ready`: no safe host-specific WebGPU/Metal
execution boundary or comparative CFD evidence has been provided. All other
registered capabilities remain `not_ready`, including `geometric_dfm`/`brep_dfm`,
`feature_based_dfm`/`feature_recognition`, `fdm_dfm`/`slicer_dry_run`,
`pcb_dfm`/`pcb_preflight`, `materials`/`material_lookup`, and `standard_parts`/`standard_part_import`. Those crates implement
no native evaluation: auto mode
delegates downstream, explicit Rust selection
fails closed, and no metrics are invented. Adapter names do not imply that an
external baseline solver was invoked.

## Native LBM input and units

Example `parameters` for `lbm_wind_tunnel`:

```json
{
  "grid": { "nx": 8, "ny": 4, "nz": 4 },
  "solid": [false, false, false, false, false, false, false, false],
  "cell_size": { "value": 10.0, "unit": "mm" },
  "time_step": { "value": 0.1, "unit": "ms" },
  "velocity": { "value": 100.0, "unit": "cm/s" },
  "kinematic_viscosity": { "value": 0.15, "unit": "cm^2/s" },
  "density": { "value": 1.2, "unit": "kg/m^3" },
  "reference_area": { "value": 1600.0, "unit": "mm^2" },
  "eddy": 0.12,
  "steps": 2,
  "average_after": 0,
  "sides": "open",
  "floor": "open"
}
```

The illustrative `solid` array above is shortened; a real case requires exactly
`nx * ny * nz` booleans in `x + nx * (y + ny * z)` order. `nx` must be a
multiple of four. Limits are 1,000,000 cells and 100,000 steps. `sides` accepts
`open`/`wrap`; `floor` accepts `open`/`wrap`/`road`. Force is averaged
from zero-based step `average_after` through the final step.

Accepted units are:

| Quantity            | Units                                 |
| ------------------- | ------------------------------------- |
| cell size           | `m`, `cm`, `mm`, `um`                 |
| time step           | `s`, `ms`, `us`                       |
| velocity            | `m/s`, `cm/s`, `mm/s`, `km/h`         |
| kinematic viscosity | `m^2/s`, `cm^2/s`, `mm^2/s`, `um^2/s` |
| density             | `kg/m^3`, `g/cm^3`, `kg/L`            |
| reference area      | `m^2`, `cm^2`, `mm^2`, `um^2`         |

Conversions are explicit: `U_lbm = U_SI dt/dx`,
`nu_lbm = nu_SI dt/dx^2`, and, with `rho_lbm = 1`,
`F_SI = F_lbm rho_SI dx^4/dt^2`. Coefficients use
`F_SI / (0.5 rho_SI U_SI^2 A_SI)`. Metadata records both input and SI values,
lattice values, and the force factor. Invalid, unstable, or non-finite cases
return an error instead of placeholder results.

## License

Aura-Lab's custom MIT license with an Anthropic exclusion is preserved verbatim
in `LICENSE`; it has not been relicensed. As the upstream README explains, this
makes the code source-available rather than open source in the strict sense.
The exclusion, copyright, and permission notices must remain with copies.
Third-party material retains its own license. See `PROVENANCE.md` for hashes
and test-data attribution and `REFERENCES.md` for scientific citations.
