#![forbid(unsafe_code)]

use engbench_adapter::{AdapterError, Request, RunOutput};

fn execute(request: &Request) -> Result<RunOutput, AdapterError> {
    match request.capability.as_str() {
        "lbm_wind_tunnel" => engbench_lbm::run_wind_tunnel(&request.parameters),
        _ => engbench_adapter::not_ready(request),
    }
}

fn main() {
    engbench_adapter::cli_main(include_str!("../capability.json"), execute);
}
