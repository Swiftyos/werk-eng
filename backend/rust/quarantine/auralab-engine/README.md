# Non-compiled Aura-Lab reference archive

This directory preserves the upstream source, tests, examples, and data for
audit. It is not a Cargo package: the original manifest and lockfile are renamed
`.quarantined`, and the parent workspace excludes `quarantine`. Nothing here
is built by `cargo test --workspace --all-targets`. Upstream revision and hashes
are recorded in `../../PROVENANCE.md`.

## Compiled ports

All generic solver cores now live under `../../crates/`:

- numerics: `math.rs`, `sym.rs`, `cx.rs`;
- optimization: `settle.rs`, `tune.rs`;
- dynamics: `gale.rs`, `motion.rs`, `senses.rs`, `walk.rs`;
- aero: `aero.rs`, `euler.rs`;
- CFD/GPU generation: `fluid.rs`, `chip.rs`;
- geometry/hydraulics: `mesh.rs`, `touch.rs`, `apart.rs`, `place.rs`, `pipes.rs`;
- structures: `frame.rs`, `hum.rs`, `hollow.rs`, `solid.rs`, `sheet.rs`,
  `panes.rs`, `shake.rs`, `struts.rs`, `sticks.rs`;
- coupled fields: `field.rs` and `field/*`;
- electromagnetics: `wires.rs`, `waves.rs`, `signal.rs`, `stage.rs`.

The ported known-answer tests live in those crates. This archive remains as a
byte-level reference and is not a second implementation.

## Intentionally excluded bridges and product code

The old `#[no_mangle] extern "C"` exports and global `UnsafeCell`/unsafe-`Sync`
buffers are not ported. Bridge-only byte-serialization tests are replaced by
owned-core tests where applicable; the old transport itself is not claimed as
tested. The complete legacy `abi.rs` and product-specific `reach.rs`/`room.rs`
are preserved under `../../../examples/auralab-shop/quarantine/`, outside common
core. GPU shader generation is ported, but WebGPU/Metal execution is not.
