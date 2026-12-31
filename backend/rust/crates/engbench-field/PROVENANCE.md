# Aura-Lab field-core provenance

Source revision: Aura-Lab engine ddeb716e028c37e1a7fa69faa65c77193a8774b7,
as recorded by the repository's rust/PROVENANCE.md. The read-only quarantine
copies under rust/quarantine/auralab-engine/ are the immediate sources:

- src/field.rs and src/field/{cubes,feel,grow,lattice,press,skin}.rs
- tests/{field,feel,grow,walls,side}.rs and tests/common/mod.rs

Solver equations, comments, and known-answer tolerances are retained. Imports
now name the shared engbench crates explicitly. The common known-answer harness
has its original comparisons and tolerances but only prints results; it does not
honor BENCH_PROOF or write into the source directory. Its unused clock_gettime
FFI helper was not needed by any ported test and was omitted.

## Bridge coverage intentionally not ported

The C ABI exports, raw-pointer/page decoders, global handle ownership, and page
error-reporting bridge in feel.rs and grow.rs are outside this owned core. No
original field/feel/grow/walls/side known-answer test called those exports, so
there are no FFI-only known-answer assertions to reproduce. The tests call the
same owned Rust solver entry points directly. C ABI symbol availability, pointer
validation, handle lifetime, and page error propagation remain bridge-only
coverage for a future native adapter boundary; they are not claimed here.

## Owned-core safety and test scope

The four-lane cube kernel uses safe, bounds-checked indexed [f32; 4] and
[f64; 4] loads/stores on every target. The crate forbids unsafe code; no raw
pointer kernel, C ABI, global mutable bridge, or unsafe Sync implementation is
present. The lattice distance table retains the original safe OnceLock cache.

No external test-data file is read by these five test binaries; their numerical
data are inline. The CalculiX reference generator tests/side.py remains in
quarantine and was not run. The upstream feel.rs::how_long timing benchmark
was already marked as ignored; that status is retained and documented because
it is not a known-answer test. No new test is ignored.
