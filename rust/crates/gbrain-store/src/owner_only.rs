//! Owner-only sources (src/core/access/owner-only.ts): a source whose config holds
//! `owner_only: true`, or whose `kind` is always owner-only (`imessage`), is read only by the
//! owner. Every page and fact policy PGLite renders for a caller that is not the owner ends with
//! the owner-only test (`ownerOnlyAllowedSql` and `ownerOnlyFactAllowedSql` in
//! src/core/search/private-visibility.ts). The TypeScript member reads which form the rendered
//! text holds and sends it as [`OwnerOnlyForm`]; an owner read renders no test, and the member
//! refuses it before the store reads.
//!
//! - `off`: the rendered text holds no owner-only test (a policy rendered for the owner, such as
//!   the evidence-origin policy of a write run by the owner).
//! - `closed` (the closed test of a read with no schema version: `ANY_OWNER_ONLY_SQL` or the held
//!   flag, GST-3032): while any source is owner-only, or the brain has held owner-only data (a mark,
//!   here), every row counts as owner-only.
//! - `fn` (`gbrain_owner_only_lineage`, schema migration v320, its `_strict` read of the
//!   `owner_only_marks` of migration v322, and its v328 form with the login's read mode, which is
//!   always the exact lineage here: the store has no logins whose reads row security narrows): the guard (any owner-only source or any mark) and the
//!   row test. A page is owner-only when its source is, when `owner_only_marks` names it (a hard
//!   delete of its owner-only input marked it, `owner_only_marks.rs`), or when it is a concept or a
//!   question with a `concept-provenance` / `synthesized_from` link to a page in an owner-only
//!   source. A fact, a take or a timeline entry is owner-only when its source is (facts) or when
//!   `owner_only_marks` names its row (the seed copies those marks, `owner_only_marks.rs`), and only
//!   while the guard is on. The SQL function also follows `derivation_inputs` up to 8 hops; the store keeps no derivation inputs
//!   (that table is written only through raw SQL, which a Rust brain refuses), so that walk finds
//!   nothing here.
//!
//! This is the one owner-only implementation: [`OwnerOnlySources`] holds the rule, a read that
//! judges many pages reads the sources once into it, and [`fact_owner_only`] is the one-shot
//! form for a fact.

use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::HashSet;

use crate::Result;
use crate::error::{SHADOW_RESEED_REQUIRED, StoreError};
use crate::facts::concept_inputs;
use crate::kv::KvRead;
use crate::owner_only_marks::{any_marked, is_marked, is_row_marked, mirror_gap};
use crate::pages::PageRecord;
use crate::sources::{all_sources, read_source};
use crate::timeline_queries::jsonb_field_text;

/// `OwnerOnlyForm` (access/owner-only.ts): which form of the owner-only test the policy renders.
/// A policy that names none takes `closed`, the form that hides the most.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnerOnlyForm {
    /// No owner-only test.
    Off,
    /// `gbrain_owner_only_lineage(table, id)` behind its guard (the strict read of the marks).
    /// Master's member names this form `lineage` (`StoreOwnerOnly` in master's
    /// store-members/private-provenance.ts: the v320 form and its v328 read-mode form), so the
    /// store reads that name as this form too.
    #[serde(alias = "lineage")]
    Fn,
    /// The closed test: any owner-only source, or the held flag (a mark, here), hides every row.
    #[default]
    Closed,
}

/// `OWNER_ONLY_KINDS`: source kinds that are owner-only whatever their flag says.
const OWNER_ONLY_KINDS: &[&str] = &["imessage"];

/// `ownerOnlySourceRowSql`: `config->>'kind' IN OWNER_ONLY_KINDS OR config->>'owner_only' = 'true'`.
pub(crate) fn owner_only_config(config: &Map<String, Value>) -> bool {
    let text = |key: &str| config.get(key).and_then(jsonb_field_text);
    text("kind").is_some_and(|kind| OWNER_ONLY_KINDS.contains(&kind.as_str()))
        || text("owner_only").as_deref() == Some("true")
}

/// `ANY_OWNER_ONLY_SQL`: the brain holds an owner-only source.
pub(crate) fn any_owner_only(read: &dyn KvRead) -> Result<bool> {
    Ok(all_sources(read)?
        .iter()
        .any(|s| owner_only_config(&s.config)))
}

/// `ownerOnlySourceSql`: the source `source_id` is owner-only. A missing source is not.
pub(crate) fn source_owner_only(read: &dyn KvRead, source_id: &str) -> Result<bool> {
    Ok(read_source(read, source_id)?.is_some_and(|s| owner_only_config(&s.config)))
}

/// `ownerOnlyFactSql(alias, form)`: whether the fact `fact_id` of `source_id` counts as owner-only.
pub(crate) fn fact_owner_only(
    read: &dyn KvRead,
    fact_id: u64,
    source_id: &str,
    form: OwnerOnlyForm,
) -> Result<bool> {
    match form {
        OwnerOnlyForm::Off => Ok(false),
        OwnerOnlyForm::Closed => Ok(any_owner_only(read)? || any_marked(read)?),
        OwnerOnlyForm::Fn => {
            OwnerOnlySources::read(read)?.fact_hidden(read, form, fact_id, source_id)
        }
    }
}

/// [`OwnerOnlySources::row_hidden`] for one row of `table`, for a read that judges rows one at a time. The sources are read
/// only when the row is marked (or the store refuses), so a read of many unmarked rows costs a point lookup each.
pub(crate) fn row_owner_only(
    read: &dyn KvRead,
    form: OwnerOnlyForm,
    table: &str,
    id: u64,
) -> Result<bool> {
    if form == OwnerOnlyForm::Fn
        && mirror_gap(read)?.is_none()
        && !is_row_marked(read, table, id)?
        && !crate::owner_only_marks::closure_open(read)?
    {
        return Ok(false);
    }
    OwnerOnlySources::read(read)?.row_hidden(read, form, table, id)
}

/// A read refused because this store was seeded by code that did not keep the owner-only state the read needs.
/// The one place the refusal is built: the code is `shadow_reseed_required`, the message names what was read (`what`),
/// the mirror marker the store holds (`found`) and the one it needs, and the next step. Nothing was read or changed.
pub(crate) fn reseed_required(what: &str, found: &str) -> StoreError {
    StoreError::new(
        SHADOW_RESEED_REQUIRED,
        format!(
            "shadow_reseed_required: this shadow copy cannot answer a non-owner read of a {what}. Its owner-only mirror \
             marker is {found}, and this build needs {need}: the seed that wrote it did not copy the owner-only marks, so \
             the copy cannot tell which rows the primary hides. Nothing was read or changed. See \
             rust/docs/store/seed.md#shadow_reseed_required. Ask the brain owner to confirm an authoritative primary and \
             approve replacing this shadow copy, then follow the documented shadow reseed steps; do not delete an \
             authoritative Rust brain.",
            need = crate::owner_only_marks::MIRROR_VERSION_TEXT,
        ),
    )
}

/// The ids of the owner-only sources (`isOwnerOnlySourceConfig`), read once per query and passed
/// to the page tests.
pub(crate) struct OwnerOnlySources {
    ids: HashSet<String>,
    /// A row was marked owner-only when its origin was deleted (`owner_only_marks`), so the guard
    /// stays on.
    marked: bool,
    /// A global mark is stored (`owner_only_marks::lineage_closed`): SQL reads lineage closed, so every concept and
    /// question reads as owner-only. Reads only: [`Self::lineage_strict`], which decides delete marks, ignores it.
    closed: bool,
    /// The shadow follower's closure mark is stored (`owner_only_marks::CLOSURE`): the function form hides every page and
    /// row while the guard is on. Reads only, like `closed`.
    closure: bool,
    /// The seed that wrote this store did not copy the owner-only marks (`owner_only_marks::mirror_gap`): the mirror
    /// marker it holds, or `absent`. A non-owner read in the function form refuses with `shadow_reseed_required`
    /// instead of guessing; the closed form already hides everything while the guard is on.
    mirror_gap: Option<String>,
}

impl OwnerOnlySources {
    pub(crate) fn read(read: &dyn KvRead) -> Result<Self> {
        let mut ids = HashSet::new();
        for source in all_sources(read)? {
            if owner_only_config(&source.config) {
                ids.insert(source.id);
            }
        }
        Ok(Self {
            ids,
            marked: any_marked(read)?,
            closed: crate::owner_only_marks::lineage_closed(read)?,
            closure: crate::owner_only_marks::closure_open(read)?,
            mirror_gap: mirror_gap(read)?,
        })
    }

    fn holds(&self, source_id: &str) -> bool {
        self.ids.contains(source_id)
    }

    /// `gbrain_owner_only_lineage()`: the brain holds an owner-only source or a mark, so the
    /// per-row test runs at all.
    pub(crate) fn guarded(&self) -> bool {
        !self.ids.is_empty() || self.marked
    }

    /// `gbrain_owner_only_lineage_strict('pages', id)`: marked, held in an owner-only source, or a
    /// concept or question with a `concept-provenance` input page in one. It ignores global marks, as
    /// SQL's does: delete marks are decided with it, so a read closure never writes a permanent mark.
    /// The `derivation_inputs` walk has no table here.
    pub(crate) fn lineage_strict(&self, read: &dyn KvRead, page: &PageRecord) -> Result<bool> {
        if is_marked(read, page.id)? || self.holds(&page.source_id) {
            return Ok(true);
        }
        if matches!(page.page_type.as_str(), "concept" | "question") {
            for input in concept_inputs(read, page)? {
                if self.holds(&input.source_id) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// `ownerOnlyPageSql(alias, form)` for a caller that is not the owner.
    pub(crate) fn page_hidden(
        &self,
        read: &dyn KvRead,
        page: &PageRecord,
        form: OwnerOnlyForm,
    ) -> Result<bool> {
        match form {
            OwnerOnlyForm::Off => Ok(false),
            OwnerOnlyForm::Closed => Ok(self.guarded()),
            // `gbrain_owner_only_lineage(t, id)`: while a global mark reads lineage closed, every concept
            // and question is owner-only; otherwise the strict lineage decides.
            OwnerOnlyForm::Fn => {
                self.refuse_unmirrored("page")?;
                Ok(self.guarded()
                    && (self.closure
                        || (self.closed
                            && matches!(page.page_type.as_str(), "concept" | "question"))
                        || self.lineage_strict(read, page)?))
            }
        }
    }

    /// The refusal of a function-form read on a store whose seed did not copy the owner-only marks.
    fn refuse_unmirrored(&self, what: &str) -> Result<()> {
        match &self.mirror_gap {
            Some(found) => Err(reseed_required(what, found)),
            None => Ok(()),
        }
    }

    /// `gbrain_owner_only_lineage(table, id)` for a row that is not a page: marked by the seed (`owner_only_marks`
    /// rows of `facts`, `takes` and `timeline_entries`), and only while the guard is on, as SQL's function is.
    /// A mark of a row alone never turns the guard on. Only the function form reads it: the closed form already
    /// hides every row while the guard is on, and the off form tests nothing.
    pub(crate) fn row_hidden(
        &self,
        read: &dyn KvRead,
        form: OwnerOnlyForm,
        table: &str,
        id: u64,
    ) -> Result<bool> {
        match form {
            OwnerOnlyForm::Off => Ok(false),
            OwnerOnlyForm::Closed => Ok(self.guarded()),
            OwnerOnlyForm::Fn => {
                self.refuse_unmirrored(row_label(table))?;
                Ok(self.guarded() && (self.closure || is_row_marked(read, table, id)?))
            }
        }
    }

    /// `ownerOnlyFactSql(facts, form)` for a caller that is not the owner: a fact held in an
    /// owner-only source or named by a fact mark is hidden (`Fn`), or every fact is while the brain
    /// holds an owner-only source or a mark (the closed form). The store keeps no `derivation_inputs`.
    pub(crate) fn fact_hidden(
        &self,
        read: &dyn KvRead,
        form: OwnerOnlyForm,
        fact_id: u64,
        source_id: &str,
    ) -> Result<bool> {
        match form {
            OwnerOnlyForm::Off => Ok(false),
            OwnerOnlyForm::Closed => Ok(self.guarded()),
            OwnerOnlyForm::Fn => {
                self.refuse_unmirrored("fact")?;
                Ok(self.holds(source_id) || self.row_hidden(read, form, "facts", fact_id)?)
            }
        }
    }
}

/// What a refusal calls the row of `table`.
fn row_label(table: &str) -> &'static str {
    match table {
        "takes" => "take",
        "timeline_entries" => "timeline entry",
        _ => "fact",
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod wire_tests {
    use super::OwnerOnlyForm;
    use serde_json::json;

    fn form(name: &str) -> Result<OwnerOnlyForm, serde_json::Error> {
        serde_json::from_value(json!(name))
    }

    #[test]
    fn master_s_lineage_name_reads_as_the_function_form() {
        assert_eq!(form("lineage").unwrap(), OwnerOnlyForm::Fn);
        assert_eq!(form("fn").unwrap(), OwnerOnlyForm::Fn);
        assert_eq!(form("closed").unwrap(), OwnerOnlyForm::Closed);
        assert_eq!(form("off").unwrap(), OwnerOnlyForm::Off);
        // A name neither side sends still refuses, so a new form is not read as an old one.
        assert!(form("mode").is_err());
        assert!(form("Lineage").is_err());
    }
}
