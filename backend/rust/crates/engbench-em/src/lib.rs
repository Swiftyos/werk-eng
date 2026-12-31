//! Electromagnetics, signal, and output-stage solver cores ported from Aura-Lab.
//!
//! These are owned Rust cores; the original C ABI is intentionally excluded.
#![forbid(unsafe_code)]

pub mod signal;
pub mod stage;
pub mod waves;
pub mod wires;
