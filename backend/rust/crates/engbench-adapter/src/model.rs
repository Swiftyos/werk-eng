use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub schema_version: u32,
    pub adapter: String,
    #[serde(rename = "crate")]
    pub crate_name: String,
    pub binary: String,
    pub version: String,
    pub status: String,
    pub not_ready_reason: Option<String>,
    pub capabilities: Vec<Capability>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capability {
    pub name: String,
    pub status: String,
    pub baseline_adapter: String,
    pub auto: bool,
    pub description: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub capability: String,
    pub parameters: Value,
    pub spine: Value,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Metric {
    pub value: f64,
    pub unit: String,
}

impl Metric {
    pub fn new(value: f64, unit: impl Into<String>) -> Self {
        Self {
            value,
            unit: unit.into(),
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct Artifact {
    pub path: String,
    pub media_type: String,
    pub role: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct RunOutput {
    pub metrics: BTreeMap<String, Metric>,
    pub artifacts: Vec<Artifact>,
    pub metadata: Map<String, Value>,
}
