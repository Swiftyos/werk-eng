//! Boundary facade for the public `fdm_dfm` adapter.
//!
//! This is a boundary facade only; no DFM algorithms have been ported.
//! Mesh validation, slicing, and G-code DFM evaluation remain unavailable,
//! so `slicer_dry_run` is explicitly `not_ready`.
#![forbid(unsafe_code)]
