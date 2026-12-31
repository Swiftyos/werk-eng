//! Boundary facade for the public `geometric_dfm` adapter.
//!
//! This is a boundary facade only; no DFM algorithms have been ported.
//! Exact B-Rep interference/clearance, tolerance stack-up, and tool-access
//! algorithms remain unavailable, so `brep_dfm` is explicitly `not_ready`.
#![forbid(unsafe_code)]
