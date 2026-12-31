//! Aura-Lab continuous and derivative-free optimization solver cores.
//!
//! These are owned Rust APIs; the former C ABI/export layer is intentionally
//! excluded. Numerical primitives come from `engbench-numerics`.
#![forbid(unsafe_code)]

pub mod settle;
pub mod tune;
