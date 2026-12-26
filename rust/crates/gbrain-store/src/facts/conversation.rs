//! Group 5 facts members, conversation fact publication: the page counts, the window stamps and
//! moves, the batch clear and the outcome-row delete (src/core/engine-sql/facts-conversation.ts).
//!
//! A conversation row is one whose `source` starts with `cli:extract-conversation-facts`
//! ([`FactRecord::conversation_slot`]); an audit row is one of the three outcome sources
//! ([`AUDIT_ROW_SOURCES`]). A row's window key is `occurrence_id:window_ordinal:window_text_sha`,
//! each part the `->>` text of its `source_window` field (a number as its JSON text); a missing
//! part makes the key NULL, which matches no key.
//!
//! - `readNewestConversationFactId(sourceId, slug)`: the largest id of the page's conversation
//!   rows, null for none.
//! - `maxConversationRowNum(sourceId, slug)`: the largest `row_num` of any row of the page.
//! - `listHeldFactSlots(sourceId, slug)`: the page's rows with a dimension, in id order, each
//!   `{ entity_slug, dimension, value_hash, valid_from }` (`valid_from` as ISO text).
//! - `countActiveConversationFacts(sourceId, slug)`: the page's conversation rows, audit rows
//!   aside, with no `expired_at`. `countPageConversationFacts` counts the same rows (#10443).
//! - `countConversationWindowFacts(sourceId, slug, key)`: the page's conversation rows with no
//!   `expired_at` anchored to window `key` (audit rows included, as the statement has no test).
//! - `countConversationFactsOutsideWindows(sourceId, slug, keys)`: the page's conversation rows,
//!   audit rows aside, with no `expired_at`, unanchored or anchored to a key not in `keys`.
//! - `stampConversationSourceWindows(pairs)`: sets `source_window` of each row by id (a JSON null
//!   window clears it). An id no row has changes nothing.
//! - `moveConversationSourceWindows(sourceId, slug, moves)`: sets `source_window` to `to` on the
//!   page's conversation rows whose window key is `from`; every move matches the keys as they were
//!   before the call, so a chain of moves applies at once.
//! - `deleteConversationOutcomeRows(sourceId, slug)`: deletes the page's audit rows, `[{ id }]`.
//! - `clearConversationPageFacts(sourceId, slug, windows?)`: the three statements of the batch
//!   clear in order (#10443), each judged on the rows as the statement before it left them:
//!   unslot the expired slotted rows (audit rows aside); delete the page's audit rows (a window
//!   clear leaves them); expire and unslot every active row that is not an audit row. The
//!   expired rows keep their row, so active reads drop them while the open loops and
//!   `superseded_by` links that name them still resolve. The answer is the sum of the last two
//!   counts.
//!
//! Every write runs in one store transaction and writes through [`write_fact`] / [`delete_fact`],
//! so the trust stamp, the purge refusal and the indexes stay as every other fact write keeps
//! them; a delete clears `superseded_by` on the rows that named the row.

use super::{AUDIT_ROW_SOURCES, FactRecord, bigint, delete_fact, page_rows, read_fact, write_fact};
use crate::Store;
use crate::env::iso;
use crate::error::Result;
use crate::jsonb::order as jsonb_order;
use crate::kv::{KvRead, KvWrite};
use crate::links::no_nul;
use crate::pages::read_page_by_id;
use crate::timeline_queries::jsonb_field_text;
use crate::trust::WriteTrust;
use serde::Deserialize;
use serde_json::{Value, json};

/// `RELINKED_DERIVED_ROW`'s context markers: the free conversation relink's, and a people promote's
/// (`PROMOTE_NOTE` followed by the candidate id).
const RELINKED_MARKER: &str = "entity relinked from ";
const PROMOTE_MARKER: &str = "entity promoted from candidate ";
/// `RELINKED_DERIVED_ROW` never takes an owner relink or an owner move (`OWNER_RELINK_NOTE`, `OWNER_MOVE_NOTE` of
/// facts/conversation-owner-guard.ts). The relink read of a row also skips `SPEAKER_UNKNOWN_NOTE`.
const OWNER_RELINK_NOTE: &str = "owner relinked from speaker_owner";
const OWNER_MOVE_NOTE: &str = "owner entity moved";
const SPEAKER_UNKNOWN_NOTE: &str = "speaker unknown";

/// `COALESCE(context, '') LIKE '%<note>%'`, where a `_` in the note matches any one character as SQL's `LIKE` does.
fn like_contains(context: &str, note: &str) -> bool {
    let pattern: Vec<char> = note.chars().collect();
    let text: Vec<char> = context.chars().collect();
    text.windows(pattern.len())
        .any(|w| w.iter().zip(&pattern).all(|(c, p)| *p == '_' || c == p))
}

/// `COALESCE(context, '') LIKE '%speaker unknown%'`: the row's speaker could not be named, so the relink leaves it.
pub(crate) fn speaker_unknown(row: &FactRecord) -> bool {
    like_contains(row.context.as_deref().unwrap_or(""), SPEAKER_UNKNOWN_NOTE)
}

/// A page of a source: the arguments of most page members.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversationPageArgs {
    pub source_id: String,
    pub slug: String,
}

impl ConversationPageArgs {
    pub(crate) fn check(&self, op: &str) -> Result<()> {
        no_nul(op, &[("sourceId", &self.source_id), ("slug", &self.slug)])
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowKeyArgs {
    pub source_id: String,
    pub slug: String,
    pub key: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowKeysArgs {
    pub source_id: String,
    pub slug: String,
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct WindowStamp {
    pub id: f64,
    pub w: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowStampArgs {
    pub pairs: Vec<WindowStamp>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct WindowMove {
    pub from: String,
    pub to: Value,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowMoveArgs {
    pub source_id: String,
    pub slug: String,
    pub moves: Vec<WindowMove>,
}

/// The `windows` of a window clear: the keys, whether they are kept (`keep`) or cleared, and
/// whether the page's unanchored rows are cleared too.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ClearWindows {
    pub keys: Vec<String>,
    pub keep: bool,
    pub unanchored: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ClearPageArgs {
    pub source_id: String,
    pub slug: String,
    pub windows: Option<ClearWindows>,
}

/// `narrowConversationExpiredCopies(sourceId, slug, facts)`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct NarrowCopiesArgs {
    pub source_id: String,
    pub slug: String,
    pub facts: Vec<String>,
}

/// The window key of a row, `None` when it is unanchored or a part is missing (SQL NULL).
pub(crate) fn window_key(row: &FactRecord) -> Option<String> {
    let window = row.source_window.as_ref()?.as_object()?;
    let part = |name: &str| window.get(name).and_then(jsonb_field_text);
    Some(format!(
        "{}:{}:{}",
        part("occurrence_id")?,
        part("window_ordinal")?,
        part("window_text_sha")?
    ))
}

/// A window as the `jsonb` column keeps it: a JSON null is SQL NULL, an object's keys in jsonb order.
fn stored_window(w: &Option<Value>) -> Option<Value> {
    w.clone().filter(|w| !w.is_null()).map(jsonb_order)
}

/// Whether the row has a `source_window` (`source_window IS NOT NULL`).
fn anchored(row: &FactRecord) -> bool {
    row.source_window.as_ref().is_some_and(|w| !w.is_null())
}

/// `key = ANY(keys)`: false for an empty list, NULL (`None`) for a NULL key, else membership.
fn key_in(key: Option<&str>, keys: &[String]) -> Option<bool> {
    if keys.is_empty() {
        return Some(false);
    }
    key.map(|k| keys.iter().any(|x| x == k))
}

/// A conversation extractor's derived row: a conversation row that is not an audit row.
pub(crate) fn derived_row(row: &FactRecord) -> bool {
    row.conversation_slot() && !row.audit_row()
}

/// `RELINKED_DERIVED_ROW`.
pub(crate) fn relinked(row: &FactRecord) -> bool {
    let context = row.context.as_deref().unwrap_or("");
    row.entity_slug.is_some()
        && (context.contains(RELINKED_MARKER) || context.contains(PROMOTE_MARKER))
        && !like_contains(context, OWNER_RELINK_NOTE)
        && !like_contains(context, OWNER_MOVE_NOTE)
}

/// `UNSLOT_SQL`: the row gives up its slot.
fn unslot(row: &mut FactRecord) {
    row.dimension = None;
    row.value = None;
    row.value_hash = None;
    row.dim_status = None;
}

/// The page predicate of a clear: the page's conversation rows, or with `windows` its derived
/// rows that the window test (`CASE WHEN source_window IS NULL ...`) takes.
fn cleared_by(row: &FactRecord, windows: Option<&ClearWindows>) -> bool {
    if !row.conversation_slot() {
        return false;
    }
    let Some(w) = windows else {
        return true;
    };
    if row.audit_row() {
        return false;
    }
    if !anchored(row) {
        return w.unanchored;
    }
    key_in(window_key(row).as_deref(), &w.keys).is_some_and(|hit| hit != w.keep)
}

impl Store {
    /// `lockPageById(pageId)`: reads the page inside a serialized store write transaction.
    /// Postgres holds the row with `FOR UPDATE`; this write boundary holds the equivalent store
    /// lock until the caller's store operation completes. A missing page is a SQL-equivalent no-op.
    pub fn lock_page_by_id(&self, page_id: u64) -> Result<()> {
        self.write(|tx| {
            let _ = read_page_by_id(&*tx, page_id)?;
            Ok(())
        })
    }

    /// `readNewestConversationFactId(sourceId, slug)`.
    pub fn read_newest_conversation_fact_id(&self, a: &ConversationPageArgs) -> Result<Value> {
        a.check("readNewestConversationFactId")?;
        let read = self.read()?;
        let rows = page_rows(&*read, &a.source_id, &a.slug)?;
        Ok(json!(
            rows.iter()
                .filter(|r| r.conversation_slot())
                .map(|r| r.id)
                .max()
        ))
    }

    /// `maxConversationRowNum(sourceId, slug)`.
    pub fn max_conversation_row_num(&self, a: &ConversationPageArgs) -> Result<Value> {
        a.check("maxConversationRowNum")?;
        let read = self.read()?;
        let rows = page_rows(&*read, &a.source_id, &a.slug)?;
        Ok(json!(rows.iter().filter_map(|r| r.row_num).max()))
    }

    /// `listHeldFactSlots(sourceId, slug)`.
    pub fn list_held_fact_slots(&self, a: &ConversationPageArgs) -> Result<Vec<Value>> {
        a.check("listHeldFactSlots")?;
        let read = self.read()?;
        Ok(page_rows(&*read, &a.source_id, &a.slug)?
            .into_iter()
            .filter(|r| r.dimension.is_some())
            .map(|r| {
                json!({
                    "entity_slug": r.entity_slug,
                    "dimension": r.dimension,
                    "value_hash": r.value_hash,
                    "valid_from": r.valid_from().map(iso),
                })
            })
            .collect())
    }

    /// `countActiveConversationFacts(sourceId, slug)`.
    pub fn count_active_conversation_facts(&self, a: &ConversationPageArgs) -> Result<i64> {
        a.check("countActiveConversationFacts")?;
        self.count_conversation_page_rows(a, |r| derived_row(r) && r.expired_at_us.is_none())
    }

    /// `countPageConversationFacts(sourceId, slug)`.
    pub fn count_page_conversation_facts(&self, a: &ConversationPageArgs) -> Result<i64> {
        a.check("countPageConversationFacts")?;
        self.count_conversation_page_rows(a, |r| derived_row(r) && r.expired_at_us.is_none())
    }

    /// `countConversationWindowFacts(sourceId, slug, key)`.
    pub fn count_conversation_window_facts(&self, a: &WindowKeyArgs) -> Result<i64> {
        no_nul(
            "countConversationWindowFacts",
            &[("sourceId", &a.source_id), ("slug", &a.slug)],
        )?;
        let page = ConversationPageArgs {
            source_id: a.source_id.clone(),
            slug: a.slug.clone(),
        };
        self.count_conversation_page_rows(&page, |r| {
            r.conversation_slot()
                && r.expired_at_us.is_none()
                && anchored(r)
                && window_key(r).as_deref() == Some(a.key.as_str())
        })
    }

    /// `countConversationFactsOutsideWindows(sourceId, slug, keys)`.
    pub fn count_conversation_facts_outside_windows(&self, a: &WindowKeysArgs) -> Result<i64> {
        no_nul(
            "countConversationFactsOutsideWindows",
            &[("sourceId", &a.source_id), ("slug", &a.slug)],
        )?;
        let page = ConversationPageArgs {
            source_id: a.source_id.clone(),
            slug: a.slug.clone(),
        };
        self.count_conversation_page_rows(&page, |r| {
            derived_row(r)
                && r.expired_at_us.is_none()
                && (!anchored(r)
                    || key_in(window_key(r).as_deref(), &a.keys).is_some_and(|hit| !hit))
        })
    }

    fn count_conversation_page_rows(
        &self,
        a: &ConversationPageArgs,
        keep: impl Fn(&FactRecord) -> bool,
    ) -> Result<i64> {
        let read = self.read()?;
        let rows = page_rows(&*read, &a.source_id, &a.slug)?;
        Ok(rows.iter().filter(|r| keep(r)).count() as i64)
    }

    /// `stampConversationSourceWindows(pairs)`.
    pub fn stamp_conversation_source_windows(&self, a: &WindowStampArgs) -> Result<()> {
        const OP: &str = "stampConversationSourceWindows";
        let mut pairs = Vec::with_capacity(a.pairs.len());
        for p in &a.pairs {
            pairs.push((bigint(OP, "id", p.id)?, stored_window(&p.w)));
        }
        let trust = &self.write_trust()?;
        self.write(|tx| {
            for (id, w) in &pairs {
                let Ok(id) = u64::try_from(*id) else {
                    continue;
                };
                let Some(old) = read_fact(&*tx, id)? else {
                    continue;
                };
                let mut new = old.clone();
                new.source_window = w.clone();
                write_fact(tx, trust, Some(&old), &new)?;
            }
            Ok(())
        })
    }

    /// `moveConversationSourceWindows(sourceId, slug, moves)`.
    pub fn move_conversation_source_windows(&self, a: &WindowMoveArgs) -> Result<()> {
        no_nul(
            "moveConversationSourceWindows",
            &[("sourceId", &a.source_id), ("slug", &a.slug)],
        )?;
        if a.moves.is_empty() {
            return Ok(());
        }
        let trust = &self.write_trust()?;
        self.write(|tx| {
            // Every key is read before any row changes: the statement sees the rows as they were.
            let rows = page_rows(&*tx, &a.source_id, &a.slug)?;
            for old in rows.into_iter().filter(|r| r.conversation_slot()) {
                let Some(key) = window_key(&old) else {
                    continue;
                };
                let Some(m) = a.moves.iter().find(|m| m.from == key) else {
                    continue;
                };
                let mut new = old.clone();
                new.source_window = stored_window(&Some(m.to.clone()));
                write_fact(tx, trust, Some(&old), &new)?;
            }
            Ok(())
        })
    }

    /// `deleteConversationOutcomeRows(sourceId, slug)`.
    pub fn delete_conversation_outcome_rows(&self, a: &ConversationPageArgs) -> Result<Vec<Value>> {
        a.check("deleteConversationOutcomeRows")?;
        let trust = &self.write_trust()?;
        self.write(|tx| {
            let mut out = Vec::new();
            for row in page_rows(&*tx, &a.source_id, &a.slug)? {
                if !AUDIT_ROW_SOURCES.contains(&row.source.as_str()) {
                    continue;
                }
                // An earlier delete may have rewritten this row (its successor cleared).
                if let Some(current) = read_fact(&*tx, row.id)? {
                    delete_fact(tx, trust, &current)?;
                    out.push(json!({ "id": row.id }));
                }
            }
            Ok(out)
        })
    }

    /// `narrowConversationExpiredCopies(sourceId, slug, facts)` (#10443): sets to `private` every extractor copy
    /// (`source LIKE 'cli:extract-conversation-facts%'`) on the page whose claim fingerprint is one of `facts`' and whose
    /// visibility is wider. This includes an active copy retained by a windowed publication as well as expired history.
    pub fn narrow_conversation_expired_copies(&self, a: &NarrowCopiesArgs) -> Result<()> {
        const OP: &str = "narrowConversationExpiredCopies";
        no_nul(OP, &[("sourceId", &a.source_id), ("slug", &a.slug)])?;
        let trust = &self.write_trust()?;
        self.write(|tx| {
            let matcher = crate::trust::fingerprint::WithdrawalMatcher::load(&*tx)?;
            let wanted: std::collections::BTreeSet<String> =
                a.facts.iter().map(|f| matcher.current(f)).collect();
            let picked: Vec<u64> = page_rows(&*tx, &a.source_id, &a.slug)?
                .into_iter()
                .filter(|r| {
                    r.source.starts_with("cli:extract-conversation-facts")
                        && r.visibility != "private"
                        && wanted.contains(&matcher.current(&r.fact))
                })
                .map(|r| r.id)
                .collect();
            update_ids(tx, trust, &picked, |r| r.visibility = "private".into())
        })
    }

    /// `clearConversationPageFacts(sourceId, slug, windows?)`.
    pub fn clear_conversation_page_facts(&self, a: &ClearPageArgs) -> Result<i64> {
        const OP: &str = "clearConversationPageFacts";
        no_nul(OP, &[("sourceId", &a.source_id), ("slug", &a.slug)])?;
        let windows = a.windows.as_ref();
        let trust = &self.write_trust()?;
        self.write(|tx| {
            let now = self.env.now_micros();
            let page = |tx: &dyn KvRead| -> Result<Vec<FactRecord>> {
                Ok(page_rows(tx, &a.source_id, &a.slug)?
                    .into_iter()
                    .filter(|r| cleared_by(r, windows))
                    .collect())
            };
            // Each step picks its rows first, as one statement sees the rows before it runs.
            let picked: Vec<u64> = page(&*tx)?
                .into_iter()
                .filter(|r| !r.audit_row() && r.expired_at_us.is_some() && r.dimension.is_some())
                .map(|r| r.id)
                .collect();
            update_ids(tx, trust, &picked, unslot)?;

            // The audit checkpoint rows are the only rows a clear deletes; a window clear leaves them.
            let picked: Vec<u64> = if windows.is_some() {
                Vec::new()
            } else {
                page(&*tx)?
                    .into_iter()
                    .filter(FactRecord::audit_row)
                    .map(|r| r.id)
                    .collect()
            };
            let audit_n = picked.len();
            delete_ids(tx, trust, &picked)?;

            let picked: Vec<u64> = page(&*tx)?
                .into_iter()
                .filter(|r| !r.audit_row() && r.expired_at_us.is_none() && !r.owner_held())
                .map(|r| r.id)
                .collect();
            let expired_n = picked.len();
            update_ids(tx, trust, &picked, |r| {
                r.expired_at_us = Some(now);
                unslot(r);
            })?;
            Ok((audit_n + expired_n) as i64)
        })
    }
}

/// Deletes the rows `ids` (each read again, as an earlier delete may have rewritten it).
fn delete_ids(tx: &mut dyn KvWrite, trust: &WriteTrust, ids: &[u64]) -> Result<()> {
    for id in ids {
        if let Some(row) = read_fact(&*tx, *id)? {
            delete_fact(tx, trust, &row)?;
        }
    }
    Ok(())
}

/// Rewrites the rows `ids` with `change`.
fn update_ids(
    tx: &mut dyn KvWrite,
    trust: &WriteTrust,
    ids: &[u64],
    change: impl Fn(&mut FactRecord),
) -> Result<()> {
    for id in ids {
        if let Some(old) = read_fact(&*tx, *id)? {
            let mut new = old.clone();
            change(&mut new);
            write_fact(tx, trust, Some(&old), &new)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{InsertFactsArgs, NewFactInput};
    use super::*;
    use crate::pages::{PageInput, PutPageOptions, read_page};
    use crate::test_support::{mem_kv, store};
    use crate::{OpenOptions, Store, SystemEnv};
    use std::sync::Arc;
    use std::sync::mpsc;
    use std::time::Duration;

    const EXTRACTOR: &str = "cli:extract-conversation-facts:v1";
    const PAGE: &str = "meetings/one";

    #[test]
    fn like_contains_reads_an_underscore_as_the_sql_single_character_wildcard() {
        assert!(like_contains("a speaker unknown b", SPEAKER_UNKNOWN_NOTE));
        assert!(!like_contains("speaker unkno", SPEAKER_UNKNOWN_NOTE));
        assert!(!like_contains("", SPEAKER_UNKNOWN_NOTE));
        // `_` in the note matches any one character, as in `LIKE`.
        assert!(like_contains(
            "owner relinked from speakerXowner",
            OWNER_RELINK_NOTE
        ));
        assert!(!like_contains(
            "owner relinked from speakerowner",
            OWNER_RELINK_NOTE
        ));
    }

    #[test]
    fn an_owner_relinked_or_moved_row_is_not_a_relinked_derived_row() {
        let row = |context: &str| FactRecord {
            entity_slug: Some("people/bob".into()),
            context: Some(context.into()),
            ..FactRecord::default()
        };
        assert!(relinked(&row("entity relinked from bob")));
        assert!(!relinked(&row(
            "entity relinked from bob; owner relinked from speaker_owner"
        )));
        assert!(!relinked(&row(
            "entity promoted from candidate 4; owner entity moved"
        )));
        assert!(speaker_unknown(&row("x; speaker unknown")));
        assert!(!speaker_unknown(&row("x")));
    }

    #[test]
    fn lock_page_by_id_reads_an_existing_page_in_the_callers_transaction_and_missing_is_a_noop() {
        let kv = mem_kv();
        let store =
            Store::open_kv(kv.clone(), Arc::new(SystemEnv), OpenOptions::default()).unwrap();
        let competing = Store::open_kv(kv, Arc::new(SystemEnv), OpenOptions::default()).unwrap();
        store
            .put_page(
                PAGE,
                &PageInput {
                    page_type: "note".into(),
                    title: "before".into(),
                    compiled_truth: "body".into(),
                    ..PageInput::default()
                },
                &PutPageOptions::default(),
            )
            .unwrap();
        let page = read_page(&*store.read().unwrap(), "default", PAGE)
            .unwrap()
            .unwrap();
        let (ready_tx, ready_rx) = mpsc::channel();
        let (start_tx, start_rx) = mpsc::channel();
        let (entered_tx, entered_rx) = mpsc::channel();
        let writer = std::thread::spawn(move || {
            ready_tx.send(()).unwrap();
            start_rx.recv().unwrap();
            let second = competing.begin_transaction(false).unwrap();
            entered_tx.send(()).unwrap();
            second.rollback_transaction().unwrap();
        });
        ready_rx.recv().unwrap();
        let tx = store.begin_transaction(false).unwrap();
        // The transaction-bound store owns the write boundary for this statement. A subsequent
        // write is visible to its own transaction but rollback proves this call did not escape it.
        tx.lock_page_by_id(page.id).unwrap();
        tx.put_page(
            PAGE,
            &PageInput {
                page_type: "note".into(),
                title: "uncommitted".into(),
                compiled_truth: "body".into(),
                ..PageInput::default()
            },
            &PutPageOptions::default(),
        )
        .unwrap();
        tx.lock_page_by_id(9_999).unwrap(); // SQL FOR UPDATE's missing-row no-op.
        start_tx.send(()).unwrap();
        assert!(
            entered_rx.recv_timeout(Duration::from_millis(25)).is_err(),
            "a competing writer must not enter before this transaction releases its serialized boundary"
        );
        tx.rollback_transaction().unwrap();
        entered_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        writer.join().unwrap();
        let after = read_page(&*store.read().unwrap(), "default", PAGE)
            .unwrap()
            .unwrap();
        assert_eq!(after.title, "before");
    }

    fn win(o: i64, ord: i64, sha: &str) -> Value {
        json!({ "occurrence_id": o, "window_ordinal": ord, "window_text_sha": sha })
    }

    fn row(window: Option<Value>) -> FactRecord {
        FactRecord {
            source: EXTRACTOR.into(),
            source_window: window,
            ..FactRecord::default()
        }
    }

    /// Inserts conversation rows `(fact, source, context, expired)` on the page.
    fn insert(store: &Store, rows: &[(&str, &str, Option<&str>, bool)]) -> Vec<u64> {
        let rows = rows
            .iter()
            .map(|(fact, source, context, expired)| NewFactInput {
                fact: Some((*fact).into()),
                source: Some((*source).into()),
                context: context.map(Into::into),
                entity_slug: context.map(|_| "people/a".into()),
                valid_from: Some("2026-01-01T00:00:00.000Z".into()),
                expired_at: expired.then(|| "2026-02-01T00:00:00.000Z".into()),
                source_markdown_slug: Some(PAGE.into()),
                ..NewFactInput::default()
            })
            .collect();
        let out = store
            .insert_facts(&InsertFactsArgs {
                rows,
                source_id: "default".into(),
                delete_for_page_first: None,
            })
            .unwrap();
        serde_json::from_value(out["ids"].clone()).unwrap()
    }

    fn page_args() -> ConversationPageArgs {
        ConversationPageArgs {
            source_id: "default".into(),
            slug: PAGE.into(),
        }
    }

    fn live_facts(store: &Store) -> Vec<String> {
        page_rows(&*store.read().unwrap(), "default", PAGE)
            .unwrap()
            .into_iter()
            .map(|r| r.fact)
            .collect()
    }

    #[test]
    fn a_window_key_is_null_when_a_part_is_missing_and_numbers_read_as_text() {
        assert_eq!(
            window_key(&row(Some(win(1, 2, "x")))).as_deref(),
            Some("1:2:x")
        );
        assert_eq!(window_key(&row(None)), None);
        assert_eq!(
            window_key(&row(Some(
                json!({ "occurrence_id": 1, "window_ordinal": 2 })
            ))),
            None
        );
        assert_eq!(window_key(&row(Some(json!([1, 2, 3])))), None);
    }

    #[test]
    fn key_membership_follows_sql_three_valued_logic() {
        let keys = vec!["1:1:x".to_string()];
        assert_eq!(key_in(None, &[]), Some(false));
        assert_eq!(key_in(None, &keys), None);
        assert_eq!(key_in(Some("1:1:x"), &keys), Some(true));
        assert_eq!(key_in(Some("1:2:y"), &keys), Some(false));
        // An anchored row with a NULL key is never cleared by a window test.
        let w = ClearWindows {
            keys: keys.clone(),
            keep: true,
            unanchored: true,
        };
        assert!(!cleared_by(
            &row(Some(json!({ "occurrence_id": 1 }))),
            Some(&w)
        ));
        assert!(cleared_by(&row(None), Some(&w)));
        assert!(!cleared_by(&row(Some(win(1, 1, "x"))), Some(&w)));
        assert!(cleared_by(&row(Some(win(1, 2, "y"))), Some(&w)));
    }

    #[test]
    fn narrowing_sets_active_and_expired_extractor_copies_of_the_named_claims_private() {
        let store = store();
        // The claim fingerprint folds case and spacing. The rows cover active and expired public
        // copies, an already-private duplicate skipped by publication, and unrelated controls.
        let row =
            |fact: &str, source: &str, slug: &str, expired: bool, visibility: &str| NewFactInput {
                fact: Some(fact.into()),
                source: Some(source.into()),
                visibility: Some(visibility.into()),
                valid_from: Some("2026-01-01T00:00:00.000Z".into()),
                expired_at: expired.then(|| "2026-02-01T00:00:00.000Z".into()),
                source_markdown_slug: Some(slug.into()),
                ..NewFactInput::default()
            };
        let out = store
            .insert_facts(&InsertFactsArgs {
                rows: vec![
                    row("Ship the thing", EXTRACTOR, PAGE, true, "world"),
                    row("Ship the thing", EXTRACTOR, PAGE, false, "world"),
                    row("Ship the thing", EXTRACTOR, PAGE, false, "private"),
                    row("Ship the thing", "cli:remember", PAGE, true, "world"),
                    row("Another claim", EXTRACTOR, PAGE, true, "world"),
                    row("Ship the thing", EXTRACTOR, "meetings/other", true, "world"),
                ],
                source_id: "default".into(),
                delete_for_page_first: None,
            })
            .unwrap();
        let ids: Vec<u64> = serde_json::from_value(out["ids"].clone()).unwrap();
        let args = |facts: &[&str]| NarrowCopiesArgs {
            source_id: "default".into(),
            slug: PAGE.into(),
            facts: facts.iter().map(|f| (*f).into()).collect(),
        };
        let visibility = |id: u64| {
            read_fact(&*store.read().unwrap(), id)
                .unwrap()
                .unwrap()
                .visibility
        };
        let before: Vec<String> = ids.iter().map(|id| visibility(*id)).collect();
        assert_eq!(
            &before[..5],
            ["world", "world", "private", "world", "world"]
        );
        // Nothing named and an unrelated claim change nothing.
        store
            .narrow_conversation_expired_copies(&args(&[]))
            .unwrap();
        assert_eq!(
            ids.iter().map(|id| visibility(*id)).collect::<Vec<_>>(),
            before
        );
        // Every extractor copy of the named claim goes private, including the active row retained by a windowed
        // publication. The pre-private duplicate, other source, unrelated claim, and other page remain unchanged.
        store
            .narrow_conversation_expired_copies(&args(&["ship the  THING"]))
            .unwrap();
        assert_eq!(
            ids.iter().map(|id| visibility(*id)).collect::<Vec<_>>(),
            vec![
                "private".to_string(),
                "private".to_string(),
                "private".to_string(),
                "world".to_string(),
                "world".to_string(),
                before[5].clone(),
            ]
        );
        // A repeat changes nothing.
        store
            .narrow_conversation_expired_copies(&args(&["ship the  THING"]))
            .unwrap();
        assert_eq!(visibility(ids[0]), "private");
    }

    #[test]
    fn moves_apply_against_the_keys_before_the_call() {
        let store = store();
        let ids = insert(
            &store,
            &[("a", EXTRACTOR, None, false), ("b", EXTRACTOR, None, false)],
        );
        store
            .stamp_conversation_source_windows(&WindowStampArgs {
                pairs: vec![
                    WindowStamp {
                        id: ids[0] as f64,
                        w: Some(win(1, 1, "x")),
                    },
                    WindowStamp {
                        id: ids[1] as f64,
                        w: Some(win(1, 2, "y")),
                    },
                ],
            })
            .unwrap();
        // x -> y and y -> z at once: the row on x lands on y, the row on y on z.
        store
            .move_conversation_source_windows(&WindowMoveArgs {
                source_id: "default".into(),
                slug: PAGE.into(),
                moves: vec![
                    WindowMove {
                        from: "1:1:x".into(),
                        to: win(1, 2, "y"),
                    },
                    WindowMove {
                        from: "1:2:y".into(),
                        to: win(1, 3, "z"),
                    },
                ],
            })
            .unwrap();
        let count = |key: &str| {
            store
                .count_conversation_window_facts(&WindowKeyArgs {
                    source_id: "default".into(),
                    slug: PAGE.into(),
                    key: key.into(),
                })
                .unwrap()
        };
        assert_eq!((count("1:1:x"), count("1:2:y"), count("1:3:z")), (0, 1, 1));
        let outside = |keys: &[&str]| {
            store
                .count_conversation_facts_outside_windows(&WindowKeysArgs {
                    source_id: "default".into(),
                    slug: PAGE.into(),
                    keys: keys.iter().map(|k| (*k).into()).collect(),
                })
                .unwrap()
        };
        assert_eq!((outside(&[]), outside(&["1:2:y"])), (2, 1));
    }

    #[test]
    fn a_whole_clear_expires_every_active_row_and_deletes_only_the_audit_rows() {
        let store = store();
        insert(
            &store,
            &[
                ("plain", EXTRACTOR, None, false),
                (
                    "relinked",
                    EXTRACTOR,
                    Some("entity relinked from bob"),
                    false,
                ),
                (
                    "old relinked",
                    EXTRACTOR,
                    Some("entity relinked from bob"),
                    true,
                ),
                (
                    "retired",
                    EXTRACTOR,
                    Some("x; retired: conversation-labels"),
                    true,
                ),
                ("EXTRACTION_COMPLETE", AUDIT_ROW_SOURCES[0], None, false),
                ("fenced", "fence", None, false),
            ],
        );
        let n = store
            .clear_conversation_page_facts(&ClearPageArgs {
                source_id: "default".into(),
                slug: PAGE.into(),
                windows: None,
            })
            .unwrap();
        // The plain and the relinked row (expired) and the outcome row (deleted).
        assert_eq!(n, 3);
        assert_eq!(
            live_facts(&store),
            vec!["plain", "relinked", "old relinked", "retired", "fenced"]
        );
        assert_eq!(
            store.count_active_conversation_facts(&page_args()).unwrap(),
            0
        );
        assert_eq!(
            store.count_page_conversation_facts(&page_args()).unwrap(),
            0
        );
        assert_eq!(
            store
                .delete_conversation_outcome_rows(&page_args())
                .unwrap(),
            Vec::<Value>::new()
        );
    }
    #[test]
    fn a_clear_keeps_what_a_person_confirmed_and_a_new_read_finds_it() {
        use crate::facts::write_path::CaptureDuplicateArgs;
        use crate::trust::TrustTier;
        for windows in [false, true] {
            let store = store();
            let ids = insert(
                &store,
                &[
                    ("plain", EXTRACTOR, None, false),
                    ("confirmed", EXTRACTOR, None, false),
                ],
            );
            let mut trust = store.write_trust().unwrap();
            trust.promotion = Some(TrustTier::UserConfirmed);
            store
                .write(|tx| {
                    update_ids(tx, &trust, &ids[1..], |r| {
                        r.trust_tier = "user_confirmed".into();
                    })
                })
                .unwrap();
            let found = |fact: &str| {
                store
                    .list_capture_duplicate_candidates(&CaptureDuplicateArgs {
                        source_id: "default".into(),
                        visibilities: vec!["private".into(), "world".into()],
                        fact: fact.into(),
                        attributed_to: None,
                        replacing_page: Some(PAGE.into()),
                        scan_limit: 5.0,
                    })
                    .unwrap()
                    .len()
            };
            assert_eq!((found("plain"), found("confirmed")), (0, 1));
            let n = store
                .clear_conversation_page_facts(&ClearPageArgs {
                    source_id: "default".into(),
                    slug: PAGE.into(),
                    windows: windows.then(|| ClearWindows {
                        keys: vec![],
                        keep: true,
                        unanchored: true,
                    }),
                })
                .unwrap();
            assert_eq!(n, 1);
            let active: Vec<String> = page_rows(&*store.read().unwrap(), "default", PAGE)
                .unwrap()
                .into_iter()
                .filter(|r| r.expired_at_us.is_none())
                .map(|r| r.fact)
                .collect();
            assert_eq!(active, vec!["confirmed"]);
        }
    }
}
