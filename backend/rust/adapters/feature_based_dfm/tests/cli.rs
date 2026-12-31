use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};

static NEXT_DIR: AtomicUsize = AtomicUsize::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let sequence = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "{}-{}-{sequence}",
            env!("CARGO_PKG_NAME"),
            std::process::id()
        ));
        if path.exists() {
            std::fs::remove_dir_all(&path).unwrap();
        }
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
    Command::new(env!("CARGO_BIN_EXE_engbench-rust-feature-based-dfm"))
}

fn run(process: &mut Command) -> Output {
    process.output().expect("adapter process should run")
}

#[test]
fn version_and_manifest_use_authoritative_names() {
    let version = run(binary().arg("--version"));
    assert!(version.status.success());
    assert_eq!(
        String::from_utf8(version.stdout).unwrap(),
        "engbench-rust-feature-based-dfm 0.1.0\n"
    );

    let manifest = run(binary().arg("manifest"));
    assert!(manifest.status.success());
    let printed = String::from_utf8(manifest.stdout).unwrap();
    assert_eq!(printed, include_str!("../capability.json"));
    assert!(printed.contains("\"adapter\": \"feature_based_dfm\""));
    assert!(printed.contains("\"crate\": \"engbench-rust-feature-based-dfm\""));
    assert!(printed.contains("\"binary\": \"engbench-rust-feature-based-dfm\""));
}

#[test]
fn feature_recognition_fails_with_structured_not_ready() {
    let dir = TestDir::new();
    let input = dir.path().join("input.json");
    std::fs::write(
        &input,
        r#"{"capability":"feature_recognition","parameters":{},"spine":{}}"#,
    )
    .unwrap();
    let output = dir.path().join("output.json");
    let result = run(binary().args([
        "run",
        "--capability",
        "feature_recognition",
        "--input",
        input.to_str().unwrap(),
        "--output",
        output.to_str().unwrap(),
    ]));

    assert_eq!(result.status.code(), Some(3));
    assert!(result.stdout.is_empty());
    let error = String::from_utf8(result.stderr).unwrap();
    assert!(error.starts_with("{\"error\":{"), "{error}");
    assert!(error.contains("\"code\":\"not_ready\""), "{error}");
    assert!(
        error.contains("\"adapter\":\"feature_based_dfm\""),
        "{error}"
    );
    assert!(
        error.contains("\"capability\":\"feature_recognition\""),
        "{error}"
    );
    assert!(error.ends_with("}}\n"), "{error}");
    assert!(!output.exists());
}
