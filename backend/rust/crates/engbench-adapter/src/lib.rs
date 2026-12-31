//! Process JSON contract shared by the thin native adapter binaries.
#![forbid(unsafe_code)]

mod cli;
mod error;
mod model;

pub use cli::{cli_main, execute_args, Handler};
pub use error::AdapterError;
pub use model::{Artifact, Capability, Manifest, Metric, Request, RunOutput};

/// Handler used by adapters whose registered capabilities are all not ready.
pub fn not_ready(request: &Request) -> Result<RunOutput, AdapterError> {
    Err(AdapterError::not_ready(
        "unknown",
        &request.capability,
        "No native execution boundary is implemented for this capability.",
    ))
}
