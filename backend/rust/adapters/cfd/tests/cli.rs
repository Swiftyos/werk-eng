use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};

static NEXT_DIR: AtomicUsize = AtomicUsize::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let sequence = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "engbench-rust-cfd-{}-{sequence}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_engbench-rust-cfd"))
}

fn run(process: &mut Command) -> Output {
    process.output().expect("adapter process should run")
}

fn input(dir: &TestDir, capability: &str, parameters: Value) -> PathBuf {
    let path = dir.path().join(format!("{capability}-input.json"));
    std::fs::write(
        &path,
        serde_json::to_vec(&json!({
            "capability": capability,
            "parameters": parameters,
            "spine": {}
        }))
        .unwrap(),
    )
    .unwrap();
    path
}

fn valid_parameters() -> Value {
    json!({
        "grid": { "nx": 8, "ny": 4, "nz": 4 },
        "solid": vec![false; 128],
        "cell_size": { "value": 10.0, "unit": "mm" },
        "time_step": { "value": 0.1, "unit": "ms" },
        "velocity": { "value": 100.0, "unit": "cm/s" },
        "kinematic_viscosity": { "value": 0.15, "unit": "cm^2/s" },
        "density": { "value": 1.2, "unit": "kg/m^3" },
        "reference_area": { "value": 1600.0, "unit": "mm^2" },
        "eddy": 0.12,
        "steps": 2
    })
}

#[test]
fn version_and_manifest_use_authoritative_names() {
    let version = run(binary().arg("--version"));
    assert!(version.status.success());
    assert_eq!(
        String::from_utf8(version.stdout).unwrap(),
        "engbench-rust-cfd 0.1.0
"
    );

    let manifest = run(binary().arg("manifest"));
    assert!(manifest.status.success());
    let printed: Value = serde_json::from_slice(&manifest.stdout).unwrap();
    let authoritative: Value = serde_json::from_str(include_str!("../capability.json")).unwrap();
    assert_eq!(printed, authoritative);
    assert_eq!(printed["adapter"], "cfd");
    assert_eq!(printed["crate"], "engbench-rust-cfd");
    assert_eq!(printed["binary"], "engbench-rust-cfd");
}

#[test]
fn gpu_capability_fails_with_structured_not_ready() {
    let dir = TestDir::new();
    let input = input(&dir, "gpu_lbm_wind_tunnel", json!({}));
    let output = dir.path().join("gpu-output.json");
    let result = run(binary().args([
        "run",
        "--capability",
        "gpu_lbm_wind_tunnel",
        "--input",
        input.to_str().unwrap(),
        "--output",
        output.to_str().unwrap(),
    ]));
    assert_eq!(result.status.code(), Some(3));
    let error: Value = serde_json::from_slice(&result.stderr).unwrap();
    assert_eq!(error["error"]["code"], "not_ready");
    assert_eq!(error["error"]["adapter"], "cfd");
    assert_eq!(error["error"]["capability"], "gpu_lbm_wind_tunnel");
    assert!(!output.exists());
}

#[test]
fn native_candidate_writes_the_public_output_contract() {
    let dir = TestDir::new();
    let input = input(&dir, "lbm_wind_tunnel", valid_parameters());
    let output = dir.path().join("nested/run-output.json");
    let result = run(binary().args([
        "run",
        "--capability",
        "lbm_wind_tunnel",
        "--input",
        input.to_str().unwrap(),
        "--output",
        output.to_str().unwrap(),
    ]));
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let value: Value = serde_json::from_slice(&std::fs::read(output).unwrap()).unwrap();
    assert_eq!(value["metadata"]["capability_status"], "candidate");
    assert_eq!(value["metadata"]["comparative_evidence"], Value::Null);
    assert_eq!(value["metadata"]["unit_conversion"]["lattice_speed"], 0.01);
    assert_eq!(value["artifacts"], json!([]));
    let metrics = value["metrics"].as_object().unwrap();
    assert_eq!(metrics.len(), 6);
    assert!(metrics
        .values()
        .all(|metric| { metric["value"].is_number() && metric["unit"].is_string() }));
    assert_eq!(metrics["drag_force"]["value"], 0.0);
    assert_eq!(metrics["drag_force"]["unit"], "N");
}
