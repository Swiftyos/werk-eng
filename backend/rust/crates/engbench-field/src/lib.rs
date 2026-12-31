//! Owned coupled field, stress, and topology solver cores ported from Aura-Lab.
//!
//! The legacy C ABI, page bridge, and process-global mutable bridge state are
//! intentionally excluded. Numerical primitives and mesh types come from the
//! shared engbench crates.

#![forbid(unsafe_code)]

pub mod field;
