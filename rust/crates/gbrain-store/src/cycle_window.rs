//! The two reads a per-source cycle's changed-page window made through raw SQL
//! (`src/core/engine-sql/cycle-window.ts`): the listing instant
//! (`readCycleListingInstant`) and one window of live pages after a cursor
//! (`listSourceChangedPagesAfter`). PGLite and Postgres run the SQL; this answers the same
//! questions from the store's page records. What each member answers:
//! rust/docs/store/cycle-window.md.
//!
//! Keys: none of its own. It reads page records.

use crate::Store;
use crate::env::{iso, parse_iso};
use crate::error::{Result, StoreError};
use crate::pages::all_pages;
use serde::Serialize;

/// A page of a window (`SourceChangedPageRow`): `updated_at` is UTC ISO with microseconds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SourceChangedPageRow {
    pub slug: String,
    pub updated_at: String,
}

/// One millisecond: the instant sits this far before the oldest write in flight.
const HOLD_BACK_US: i64 = 1_000;
/// Ten minutes: the longest the instant is held back.
const MAX_HOLD_US: i64 = 600_000_000;

impl Store {
    /// The cycle's listing instant, as UTC ISO text with microseconds: now, moved back to just before the oldest write
    /// still in flight (an open transaction, or a write that has not committed), but never more than ten minutes
    /// (`GREATEST(LEAST(now, oldest - 1ms), now - 10min)`, src/core/engine-sql/cycle-reads.ts). A page written in
    /// that write carries its start as `updated_at`, so a cursor stamped past the start would skip the page once the
    /// write commits. A store bound to a transaction answers its own now: its clock is the transaction's start.
    ///
    /// In multi-user mode explicit transactions run optimistically and a page is stamped with its write's start, so
    /// the store holds the instant back with the start of every open write (`open_writes.rs`): one millisecond
    /// before the oldest, never more than ten minutes before now. With multi-user mode off the store tracks its
    /// own writes in memory (`write_watch.rs`).
    pub fn read_cycle_listing_instant(&self) -> Result<String> {
        if self.multiuser() {
            return Ok(iso(self.open_writes.listing_instant(&*self.env)));
        }
        let now = self.env.now_micros();
        let held = match (&self.bound, self.writes.oldest()) {
            (None, Some(oldest)) => now
                .min(oldest.saturating_sub(HOLD_BACK_US))
                .max(now - MAX_HOLD_US),
            _ => now,
        };
        Ok(iso(held))
    }

    /// Up to `limit` live pages of `source_id` after the cursor `(since, slug)`, ordered by
    /// `(updated_at, slug bytes)`; every page when `since` is `None`. `since` is UTC ISO text, the
    /// shape the cursor is written in; another shape refuses.
    pub fn list_source_changed_pages_after(
        &self,
        source_id: &str,
        since: Option<&str>,
        slug: &str,
        limit: usize,
    ) -> Result<Vec<SourceChangedPageRow>> {
        let after = match since {
            Some(text) => Some(
                parse_iso(text)
                    .ok_or_else(|| StoreError::invalid("a window cursor must be UTC ISO text"))?,
            ),
            None => None,
        };
        let read = self.read()?;
        let mut rows: Vec<(i64, String)> = all_pages(&*read)?
            .into_iter()
            .filter(|p| p.source_id == source_id && p.deleted_at_us.is_none())
            .filter(|p| match after {
                None => true,
                Some(at) => (p.updated_at_us, p.slug.as_bytes()) > (at, slug.as_bytes()),
            })
            .map(|p| (p.updated_at_us, p.slug))
            .collect();
        rows.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.as_bytes().cmp(b.1.as_bytes()))
        });
        rows.truncate(limit);
        Ok(rows
            .into_iter()
            .map(|(at, slug)| SourceChangedPageRow {
                slug,
                updated_at: iso(at),
            })
            .collect())
    }
}
