//! Aura-Lab dynamics and walking solver cores, with owned Rust APIs.
//!
//! The former C ABI and process-global export layer are deliberately not part
//! of this crate. Numerical primitives come from `engbench-numerics`; gait
//! optimization uses `engbench-opt` explicitly.
#![forbid(unsafe_code)]

pub mod gale;
pub mod motion;
pub mod senses;
pub mod walk;
