//! Rust solver facade for the public `cfd` adapter.
//!
//! Domain solver facades are compiled here; public capabilities remain gated by capability.json and comparative evidence.
#![forbid(unsafe_code)]

pub use engbench_gpu as gpu;
pub use engbench_lbm as lbm;
