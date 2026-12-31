//! Rust solver facade for the public `mdo` adapter.
//!
//! Domain solver facades are compiled here; public capabilities remain gated by capability.json and comparative evidence.
#![forbid(unsafe_code)]

pub use engbench_dynamics as dynamics;
pub use engbench_field as field;
pub use engbench_opt as opt;
pub use engbench_structures as structures;
