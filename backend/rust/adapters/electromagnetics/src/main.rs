#![forbid(unsafe_code)]

fn main() {
    engbench_adapter::cli_main(
        include_str!("../capability.json"),
        engbench_adapter::not_ready,
    );
}
