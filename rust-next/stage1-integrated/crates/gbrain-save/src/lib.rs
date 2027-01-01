//! The commands with which people and agents save things: from what they ask for to the finished files that go into the queue in front of Git,
//! and the answer they get.
//!
//! A command never works out what a sentence means. It checks who asks, changes the lines it was asked to change, and says what became of them.

pub mod commands;
pub mod facts;
pub mod host;
mod kept;
mod left_out;
pub mod memory;
pub mod page;
mod pages;
mod requests;
mod timeline;
pub mod time;

use serde_json::{Value, json};
use std::borrow::Cow;

/// Why nothing was saved, and what to do instead. The codes are those of today's GBrain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub code: Cow<'static, str>,
    pub message: String,
    pub suggestion: String,
}
impl Refusal {
    pub fn to_json(&self) -> Value {
        json!({ "code": self.code, "message": self.message, "suggestion": self.suggestion })
    }
}
pub type Result<T> = std::result::Result<T, Refusal>;

pub fn refuse<T>(
    code: &'static str,
    message: impl Into<String>,
    suggestion: impl Into<String>,
) -> Result<T> {
    Err(Refusal {
        code: code.into(),
        message: message.into(),
        suggestion: suggestion.into(),
    })
}
