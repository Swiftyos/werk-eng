//! Owned structural solver cores ported from Aura-Lab.
//!
//! The frame, vibration, and hollow-section modules stay together because
//! their public types and internal helpers are cyclic. All solver state is
//! owned by its caller; there is no C ABI or global mutable solver state.
#![forbid(unsafe_code)]

pub mod frame;
pub mod hollow;
pub mod hum;
pub mod panes;
pub mod shake;
pub mod sheet;
pub mod solid;
pub mod sticks;
pub mod struts;
