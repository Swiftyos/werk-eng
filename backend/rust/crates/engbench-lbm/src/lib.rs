//! Product-independent lattice-Boltzmann implementation and owned native boundary.

pub mod fluid;
pub mod wind_tunnel;

pub use wind_tunnel::run_wind_tunnel;
