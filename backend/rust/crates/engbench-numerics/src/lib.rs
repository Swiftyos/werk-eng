//! Shared, product-independent numerical types ported from Aura-Lab.
#![forbid(unsafe_code)]

pub mod cx;
pub mod math;
pub mod sym;

pub use math::{v3, Quat, Rng, M3, V3};
