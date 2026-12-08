//! Engine migration: the source-side reads of `gbrain migrate --to <engine>`
//! (`engine-sql/engine-migration.ts`), so a Rust brain can be the brain a migration moves.
//!
//! - `readEngineMigrationHistory`: the write history the legacy copier refuses to discard. The
//!   store keeps write requests (`J`) and fact withdrawals (`t 0x01`); it records no belief events
//!   and no worktrees, so those two tables never hold rows here. Page versions are the `V` keys.
//! - `readMigrationRows('facts' | 'open_loops' | 'loop_suppressions')`: every fact row as
//!   `SELECT *` reads it (the single-fact decision's row, `embedding` as vector text), every loop
//!   row and every loop mute, by id. `sources` is composed in TypeScript.
//! - `countLiveTimelineEntries`: the timeline rows of live pages (an event row whose event page is soft-deleted is not
//!   counted).
//! - `readMigrationRederiveState`: the `needs_rederive` marks with their rows' identity and the event timeline rows.
//!
//! `listManualLinkTransitions` lives with the transitions (`link_queries/link_temporal.rs`).
//! See rust/docs/store/engine-migration.md.

use crate::error::{INVALID_ARGUMENT, Result, StoreError};
use crate::facts::FactRecord;
use crate::facts::doctor::every_fact;
use crate::facts::loops::mutes::{SUPPRESSION_COLUMNS, migration_rows as suppression_rows};
use crate::facts::loops::{all_rows, row_json};
use crate::facts::purge::select_star;
use crate::kv::{KvRead, scan_prefix};
use crate::pages::{all_pages, read_page_by_id};
use crate::trust::withdrawals::WITHDRAWAL;
use crate::{Store, keys};
use serde_json::{Value, json};

/// Whether any key starts with `prefix`.
fn any_under(read: &dyn KvRead, prefix: &[u8]) -> Result<bool> {
    let mut found = false;
    scan_prefix(read, prefix, false, &mut |_, _| {
        found = true;
        false
    })?;
    Ok(found)
}

/// How many keys start with `prefix`.
fn count_under(read: &dyn KvRead, prefix: &[u8]) -> Result<u64> {
    let mut n = 0u64;
    scan_prefix(read, prefix, false, &mut |_, _| {
        n += 1;
        true
    })?;
    Ok(n)
}

/// `{ columns, rows }`: `columns` are the keys of a row, in the row's order.
fn table(columns: Vec<String>, rows: Vec<Value>) -> Value {
    json!({ "columns": columns, "rows": rows })
}

fn keys_of(row: &Value) -> Vec<String> {
    row.as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default()
}

impl Store {
    /// `readEngineMigrationHistory()`: `{ held, pageVersions }`. `held` names, in the order the
    /// refusal does, the history tables with a row: `persistence_requests` (a write request is
    /// recorded) and `fact_withdrawals` (a withdrawal is recorded).
    pub fn read_engine_migration_history(&self) -> Result<Value> {
        let read = self.read()?;
        let mut held = Vec::new();
        if any_under(&*read, &[keys::REQUEST])? {
            held.push("persistence_requests");
        }
        if any_under(&*read, &[keys::TRUST, WITHDRAWAL])? {
            held.push("fact_withdrawals");
        }
        let page_versions = count_under(&*read, &[keys::VERSION])?;
        Ok(json!({ "held": held, "pageVersions": page_versions }))
    }

    /// `readMigrationRows(table)` for `facts`, `open_loops` and `loop_suppressions`: every row by
    /// id with every column the store keeps. Another table refuses `INVALID_ARGUMENT`.
    pub fn read_migration_rows(&self, table_name: &str) -> Result<Value> {
        let read = self.read()?;
        match table_name {
            "facts" => {
                let mut facts = every_fact(&*read)?;
                facts.sort_by_key(|r| r.id);
                let rows: Vec<Value> = facts.iter().map(select_star).collect();
                Ok(table(keys_of(&select_star(&FactRecord::default())), rows))
            }
            "open_loops" => {
                let mut loops = all_rows(&*read, "readMigrationRows")?;
                loops.sort_by_key(|(id, _)| *id);
                let rows: Vec<Value> = loops.iter().map(|(id, r)| row_json(*id, r)).collect();
                Ok(table(
                    LOOP_COLUMNS.iter().map(|c| (*c).to_string()).collect(),
                    rows,
                ))
            }
            "loop_suppressions" => Ok(table(
                SUPPRESSION_COLUMNS
                    .iter()
                    .map(|c| (*c).to_string())
                    .collect(),
                suppression_rows(&*read)?,
            )),
            other => Err(StoreError::new(
                INVALID_ARGUMENT,
                format!(
                    "readMigrationRows: the store reads facts, open_loops and loop_suppressions, not {other}"
                ),
            )),
        }
    }

    /// `countLiveTimelineEntries()`: the timeline rows of pages that are not soft-deleted.
    pub fn count_live_timeline_entries(&self) -> Result<u64> {
        let read = self.read()?;
        let mut n = 0u64;
        for page in all_pages(&*read)? {
            if page.deleted_at_us.is_none() {
                n += count_under(&*read, &keys::timeline_prefix(page.id))?;
            }
        }
        // An event row whose event page is soft-deleted is not copied (`copyMigrationEventTimeline`), so it is not
        // counted: `LEFT JOIN pages ep ... AND (te.event_page_id IS NULL OR ep.deleted_at IS NULL)`.
        for entry in crate::cli_reads::doctor_facts_trust::timeline_entries(&*read)? {
            let Some(event_id) = entry.event_page_id else {
                continue;
            };
            let live_owner =
                read_page_by_id(&*read, entry.page_id)?.is_some_and(|p| p.deleted_at_us.is_none());
            let event_deleted =
                read_page_by_id(&*read, event_id)?.is_some_and(|p| p.deleted_at_us.is_some());
            if live_owner && event_deleted {
                n -= 1;
            }
        }
        Ok(n)
    }

    /// `readMigrationRederiveState()`: the `needs_rederive` marks with their rows' identity, and the event and
    /// life-chronicle timeline rows of live pages (`copyMigrationNeedsRederive`, `copyMigrationEventTimeline`).
    pub fn read_migration_rederive_state(&self) -> Result<Value> {
        let read = self.read()?;
        let marks = crate::generations::needs_rederive::migration_marks(&*read)?;
        let mut events = Vec::new();
        let mut entries = crate::cli_reads::doctor_facts_trust::timeline_entries(&*read)?;
        entries.sort_by_key(|e| e.id);
        for entry in entries {
            let Some(page) = crate::pages::read_page_by_id(&*read, entry.page_id)? else {
                continue;
            };
            if page.deleted_at_us.is_some() {
                continue;
            }
            if entry.event_page_id.is_none() && !entry.source.starts_with("life-chronicle:event:") {
                continue;
            }
            let event = match entry.event_page_id {
                Some(id) => crate::pages::read_page_by_id(&*read, id)?,
                None => None,
            };
            events.push(json!({
                "page_slug": page.slug, "page_source_id": page.source_id,
                "event_slug": event.as_ref().map(|p| p.slug.clone()),
                "event_source_id": event.as_ref().map(|p| p.source_id.clone()),
                "date": entry.date, "source": entry.source, "summary": entry.summary, "detail": entry.detail,
                "is_event": entry.event_page_id.is_some(),
                "event_deleted": event.as_ref().is_some_and(|p| p.deleted_at_us.is_some()),
            }));
        }
        Ok(json!({ "marks": marks, "events": events }))
    }
}

/// The `open_loops` columns `row_json` emits, in its order.
const LOOP_COLUMNS: [&str; 22] = [
    "id",
    "source_id",
    "dedup_key",
    "loop_type",
    "counterparty_slug",
    "counterparty_email",
    "summary",
    "evidence",
    "thread_id",
    "page_slug",
    "due_at",
    "status",
    "detector",
    "confidence",
    "fact_id",
    "opened_at",
    "last_activity_at",
    "closed_at",
    "closed_by",
    "created_at",
    "updated_at",
    "counterparty_source_id",
];
