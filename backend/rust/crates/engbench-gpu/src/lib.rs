//! Owned WGSL/Metal shader and buffer generation for the LBM fluid core.
//!
//! This crate generates shader text and buffer layout metadata only. It does
//! not contain a WebGPU or Metal executor and does not run work on a GPU.
#![forbid(unsafe_code)]

pub mod chip;
