//! Aerodynamic solver cores ported from the Aura-Lab engine.
//!
//! The vortex-lattice/blade-element and Euler solvers remain owned Rust cores;
//! the original C ABI is intentionally not part of this crate.
#![forbid(unsafe_code)]

pub mod aero;
pub mod euler;
