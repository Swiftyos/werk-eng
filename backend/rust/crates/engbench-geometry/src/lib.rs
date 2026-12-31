//! Product-independent geometry kernels ported from Aura-Lab.
//! Owned data structures only: no FFI bridge or global mutable solver state.
#![forbid(unsafe_code)]

pub mod apart;
pub mod mesh;
pub mod place;
pub mod touch;
