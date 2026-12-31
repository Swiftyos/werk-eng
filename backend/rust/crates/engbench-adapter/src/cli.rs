use crate::{AdapterError, Manifest, Request, RunOutput};
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};

pub type Handler = fn(&Request) -> Result<RunOutput, AdapterError>;

/// Run one adapter process, printing manifests/errors and exiting nonzero on failure.
pub fn cli_main(manifest_json: &str, handler: Handler) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match execute_args(manifest_json, &args, handler) {
        Ok(Some(text)) => print!("{text}"),
        Ok(None) => {}
        Err(error) => {
            let code = error.exit_code();
            let payload = json!({ "error": error });
            eprintln!(
                "{}",
                serde_json::to_string(&payload).unwrap_or_else(|_| {
                    r#"{"error":{"code":"internal","message":"Could not serialize error"}}"#.into()
                })
            );
            if code != 0 {
                std::process::exit(code);
            }
        }
    }
}

/// Execute parsed process arguments. Ok(Some(_)) is text for stdout; Ok(None)
/// means a run output file was written successfully.
pub fn execute_args(
    manifest_json: &str,
    args: &[String],
    handler: Handler,
) -> Result<Option<String>, AdapterError> {
    let manifest: Manifest = serde_json::from_str(manifest_json)
        .map_err(|error| AdapterError::new("invalid_manifest", error.to_string()))?;
    validate_manifest(&manifest)?;

    match args {
        [arg] if arg == "--version" || arg == "-V" => {
            Ok(Some(format!("{} {}\n", manifest.binary, manifest.version)))
        }
        [arg] if arg == "manifest" => {
            let mut text = manifest_json.to_owned();
            if !text.ends_with('\n') {
                text.push('\n');
            }
            Ok(Some(text))
        }
        [arg, ..] if arg == "run" => run(&manifest, &args[1..], handler).map(|_| None),
        [] => Err(usage()),
        _ => Err(usage()),
    }
}

fn validate_manifest(manifest: &Manifest) -> Result<(), AdapterError> {
    if manifest.schema_version != 1 {
        return Err(AdapterError::new(
            "invalid_manifest",
            format!("Unsupported schema_version {}", manifest.schema_version),
        ));
    }
    if manifest.adapter.is_empty()
        || manifest.crate_name.is_empty()
        || manifest.binary.is_empty()
        || manifest.version.is_empty()
    {
        return Err(AdapterError::new(
            "invalid_manifest",
            "Adapter, crate, binary, and version names must be nonempty.",
        ));
    }
    if manifest.status != "not_ready" && manifest.status != "candidate" {
        return Err(AdapterError::new(
            "invalid_manifest",
            "Only not_ready and candidate statuses are accepted; no capability is evidence-enabled.",
        ));
    }
    Ok(())
}

fn run(manifest: &Manifest, args: &[String], handler: Handler) -> Result<RunOutput, AdapterError> {
    let mut capability = None;
    let mut input = None;
    let mut output = None;
    let mut index = 0;
    while index < args.len() {
        let flag = args[index].as_str();
        if !matches!(flag, "--capability" | "--input" | "--output") {
            return Err(usage());
        }
        let value = args
            .get(index + 1)
            .ok_or_else(|| AdapterError::new("usage", format!("{flag} requires a value")))?;
        let slot = match flag {
            "--capability" => &mut capability,
            "--input" => &mut input,
            "--output" => &mut output,
            _ => unreachable!(),
        };
        if slot.replace(value.clone()).is_some() {
            return Err(AdapterError::new(
                "usage",
                format!("{flag} may only be supplied once"),
            ));
        }
        index += 2;
    }
    let (Some(capability), Some(input), Some(output)) = (capability, input, output) else {
        return Err(usage());
    };

    let input_path = PathBuf::from(&input);
    let input_text = std::fs::read_to_string(&input_path).map_err(|error| {
        AdapterError::invalid_input(format!("Could not read {}: {error}", input_path.display()))
    })?;
    let request: Request = serde_json::from_str(&input_text)
        .map_err(|error| AdapterError::invalid_input(format!("Invalid input JSON: {error}")))?;
    if request.capability != capability {
        return Err(AdapterError::invalid_input(format!(
            "--capability {capability:?} does not match input capability {:?}",
            request.capability
        )));
    }
    if !request.parameters.is_object() {
        return Err(AdapterError::invalid_input("parameters must be an object"));
    }
    if !request.spine.is_object() {
        return Err(AdapterError::invalid_input("spine must be an object"));
    }

    let registered = manifest
        .capabilities
        .iter()
        .find(|item| item.name == capability);
    let Some(registered) = registered else {
        if manifest.capabilities.is_empty() && manifest.status == "not_ready" {
            return Err(AdapterError::not_ready(
                &manifest.adapter,
                &capability,
                manifest
                    .not_ready_reason
                    .as_deref()
                    .unwrap_or("This adapter has no registered native capabilities."),
            ));
        }
        return Err(AdapterError::new(
            "unknown_capability",
            format!(
                "Capability {capability:?} is not registered for {}",
                manifest.adapter
            ),
        )
        .with_context(&manifest.adapter, &capability));
    };

    match registered.status.as_str() {
        "not_ready" => {
            let reason = match &manifest.not_ready_reason {
                Some(top_reason) => format!("{} {top_reason}", registered.description),
                None => registered.description.clone(),
            };
            return Err(AdapterError::not_ready(
                &manifest.adapter,
                &capability,
                reason,
            ));
        }
        "candidate" => {}
        _ => {
            return Err(AdapterError::new(
                "invalid_manifest",
                format!(
                    "Capability {capability:?} has unsupported status {:?}; no capability is evidence-enabled",
                    registered.status
                ),
            )
            .with_context(&manifest.adapter, &capability));
        }
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(&request)));
    let mut output_value = match result {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => {
            return Err(error.with_context(&manifest.adapter, &capability));
        }
        Err(_) => {
            return Err(AdapterError::new(
                "internal",
                "Native capability handler panicked; no output was written.",
            )
            .with_context(&manifest.adapter, &capability));
        }
    };
    validate_output(&output_value)?;
    output_value
        .metadata
        .insert("adapter".into(), Value::String(manifest.adapter.clone()));
    output_value
        .metadata
        .insert("capability".into(), Value::String(capability.clone()));
    output_value.metadata.insert(
        "capability_status".into(),
        Value::String(registered.status.clone()),
    );
    // Candidate execution is not comparative evidence and must never imply enablement.
    output_value
        .metadata
        .insert("comparative_evidence".into(), Value::Null);

    let output_path = PathBuf::from(&output);
    if let Some(parent) = output_path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            AdapterError::new(
                "io",
                format!("Could not create {}: {error}", parent.display()),
            )
        })?;
    }
    let mut encoded = serde_json::to_string_pretty(&output_value)
        .map_err(|error| AdapterError::new("internal", error.to_string()))?;
    encoded.push('\n');
    std::fs::write(&output_path, encoded).map_err(|error| {
        AdapterError::new(
            "io",
            format!("Could not write {}: {error}", output_path.display()),
        )
    })?;
    Ok(output_value)
}

fn validate_output(output: &RunOutput) -> Result<(), AdapterError> {
    for (name, metric) in &output.metrics {
        if !metric.value.is_finite() {
            return Err(AdapterError::new(
                "numerical_failure",
                format!("Metric {name:?} is not finite; no output was written"),
            ));
        }
        if metric.unit.is_empty() {
            return Err(AdapterError::new(
                "internal",
                format!("Metric {name:?} has an empty unit"),
            ));
        }
    }
    for artifact in &output.artifacts {
        let path = Path::new(&artifact.path);
        let valid = !artifact.path.is_empty()
            && path.is_relative()
            && path
                .components()
                .all(|component| matches!(component, Component::Normal(_) | Component::CurDir));
        if !valid {
            return Err(AdapterError::new(
                "internal",
                format!(
                    "Artifact path {:?} must be relative to the run directory",
                    artifact.path
                ),
            ));
        }
        if artifact.media_type.is_empty() || artifact.role.is_empty() {
            return Err(AdapterError::new(
                "internal",
                "Artifact media_type and role must be nonempty",
            ));
        }
    }
    Ok(())
}

fn usage() -> AdapterError {
    AdapterError::new(
        "usage",
        "Usage: BINARY --version | manifest | run --capability NAME --input INPUT.json --output OUTPUT.json",
    )
}
