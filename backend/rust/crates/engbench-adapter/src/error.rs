use serde::Serialize;
use std::fmt::{Display, Formatter};

/// A structured failure suitable for the adapter process boundary.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct AdapterError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adapter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capability: Option<String>,
}

impl AdapterError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            adapter: None,
            capability: None,
        }
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new("invalid_input", message)
    }

    pub fn not_ready(
        adapter: impl Into<String>,
        capability: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            code: "not_ready".into(),
            message: reason.into(),
            adapter: Some(adapter.into()),
            capability: Some(capability.into()),
        }
    }

    pub fn with_context(
        mut self,
        adapter: impl Into<String>,
        capability: impl Into<String>,
    ) -> Self {
        self.adapter = Some(adapter.into());
        self.capability = Some(capability.into());
        self
    }

    pub fn exit_code(&self) -> i32 {
        match self.code.as_str() {
            "not_ready" => 3,
            "usage" | "invalid_input" | "unknown_capability" | "invalid_manifest" => 2,
            _ => 1,
        }
    }
}

impl Display for AdapterError {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AdapterError {}
