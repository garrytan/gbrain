//! Pages. Mentions of crate::facts in comments do not count.
use crate::Kv;
use crate::kv;

pub struct PageRecord;

pub fn count() -> usize {
    // crate::facts::FactRecord would cross a boundary, but this is a comment.
    let _not_code = "crate::facts::FactRecord";
    let _raw = r#"use crate::facts::FactRecord;"#;
    0
}

pub(in crate::pages) fn visibility_paths_are_not_imports() {}

pub fn takes_kv(_: &dyn Kv, _: &dyn kv::Kv) {}

#[derive(serde::Deserialize)]
pub struct Row {
    #[serde(deserialize_with = "crate::facts::de_fact")]
    pub fact: u32,
}
