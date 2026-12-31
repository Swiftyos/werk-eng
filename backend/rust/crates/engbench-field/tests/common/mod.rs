//! Known-answer harness ported from Aura-Lab's tests/common/mod.rs.
//! Results are printed deterministically; this owned-core harness never writes
//! proof files into the source tree. The unused FFI clock helper was not ported.
pub fn known(solver: &str, case: &str, got: f64, want: f64, tol: f64, source: &str) {
    let off = if want.abs() > 1e-12 {
        (got - want) / want
    } else {
        got - want
    };
    let _ = source;
    println!(
        "{solver:10} {case:58} got {got:12.5} want {want:12.5} off {:+.2}%",
        off * 100.0
    );
    assert!(
        off.abs() <= tol,
        "{solver}: {case}: got {got}, want {want}, off by {:.2}% (allowed {:.2}%)",
        off * 100.0,
        tol * 100.0
    );
}
