//! Boundary facade for the public `pcb_dfm` adapter.
//!
//! This is a boundary facade only; no DFM algorithms have been ported.
//! PCB ERC/DRC, fabrication-rule checks, and reflow evaluation remain
//! unavailable, so `pcb_preflight` is explicitly `not_ready`.
#![forbid(unsafe_code)]
