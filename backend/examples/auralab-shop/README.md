# Aura-Lab shop project-owned quarantine

This directory preserves product-specific Aura-Lab container-chopshop code; it
is not common eng-bench core and is not a compiled adapter. No `spine.yaml`,
project scripts, run evidence, or buildable eng-bench project is claimed here.

`quarantine/reach.rs` and `quarantine/room.rs` explicitly implement one
container chopshop's layout, reach, transfer, air, and thermal rules. Their
original tests are under `quarantine/tests/`. `quarantine/abi.rs` is the complete legacy
ABI archive, kept here because it also exports those shop entry points alongside
the old global `UnsafeCell`/unsafe-`Sync` boundary; none of it is compiled. These files must stay project-owned and must not
be imported by `rust/crates` or any common adapter. They are excluded from the
Cargo workspace and have not been run.

Upstream revision: `ddeb716e028c37e1a7fa69faa65c77193a8774b7`. The custom
Aura-Lab license is preserved at `../../rust/LICENSE`; see
`../../rust/PROVENANCE.md`.
