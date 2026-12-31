//! Known-answer assertions shared by this crate's integration tests.
//!
//! The quarantine harness also had an unused `worked` helper built on an
//! unsafe `clock_gettime` FFI call. It is omitted so this crate can forbid
//! unsafe code; no requested test called that helper.
pub fn known(solver: &str, case: &str, got: f64, want: f64, tol: f64, _source: &str) {
    let off = if want.abs() > 1e-12 {
        (got - want) / want
    } else {
        got - want
    };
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
