//! Timeline entries: the `timeline_entries` table of the PGLite engine.
//!
//! An entry lives at `E page_id date entry_id`, so one reverse scan of a page reads
//! `ORDER BY date DESC, id DESC` and the `after` / `before` filters are key ranges.
//! `D page_id date sha256(summary) source -> entry_id` is the
//! `(page_id, date, md5(summary), source)` dedup index (a different digest, the same rule).
//! `G page_id` holds the newest `created_at` of the page's entries, which is what the `stale` flag
//! of keyword search compares with the page's `updated_at`. Deleting a page removes all three.
//!
//! Dates: Postgres casts many spellings to `date`. This engine takes `YYYY-MM-DD` or
//! `YYYY/MM/DD`, optionally followed by `T` or a space and a time (`HH:MM[:SS[.f]]` and an optional
//! zone, `clock.rs`) it reads whole and then drops, and refuses the rest with `invalid_argument`.
//! A date that does not exist (`2026-02-30`) is refused too.
//!
//! Write receipts and trust: every entry written through [`insert_entry`] or [`put_entry`] is
//! stamped with the write's actor, as the PGLite attribution trigger stamps it (`receipt.rs`), and
//! with its trust tier and write origin, as the `trust_tier_stamp` trigger stamps them (`tier.rs`).

use crate::env::iso;
use crate::error::{CONSTRAINT_VIOLATION, INVALID_ARGUMENT, Result, StoreError};
use crate::facts::{OwnerOnlySources, PrivacyPolicy, page_hidden};
use crate::kv::{KvRead, KvWrite, prefix_end, scan_prefix};
use crate::links::{missing, no_nul};
use crate::owner_only::OwnerOnlyForm;
use crate::pages::{
    PageRecord, clean, next_id, read_page, read_page_by_id, read_page_through_alias, scope_sources,
};
use crate::sources::DEFAULT_SOURCE;
use crate::trust::TrustPolicy;
use crate::{Store, get_json, keys, put_json};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

mod clock;
mod held;
mod receipt;
mod tier;
pub(crate) use crate::write_receipt::WriteReceipt as TimelineReceipt;
pub use held::HeldTimelineSpec;
pub(crate) use tier::TimelineTrust;

pub(crate) const NEXT_TIMELINE_ID: &str = "next_timeline_id";

/// What is stored for a timeline entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct TimelineRecord {
    pub id: u64,
    pub page_id: u64,
    /// `YYYY-MM-DD`.
    pub date: String,
    pub source: String,
    pub summary: String,
    pub detail: String,
    #[serde(default)]
    pub event_page_id: Option<u64>,
    pub created_at_us: i64,
    /// The write receipt. Absent in a record stored before it, and omitted while every column is null.
    #[serde(default, skip_serializing_if = "TimelineReceipt::is_empty")]
    pub receipt: TimelineReceipt,
    /// `trust_tier` and `write_origin`. Absent in a record stored before them, and omitted while the
    /// tier is `unknown` with no origin.
    #[serde(default, skip_serializing_if = "TimelineTrust::is_empty")]
    pub trust: TimelineTrust,
}

impl TimelineRecord {
    pub(crate) fn dedup_key(&self) -> Vec<u8> {
        let digest: [u8; 32] = Sha256::digest(self.summary.as_bytes()).into();
        keys::timeline_dedup(self.page_id, &self.date, &digest, &self.source)
    }

    /// The `TimelineEntry` row with its receipt and trust columns, in the column order of a brain at
    /// schema v121 or later (`SELECT te.*`): the table's own columns, then the write-attribution
    /// columns of v193, then the trust columns of v226. A brain created before v121 lists
    /// `event_page_id` after `created_at` instead; that order is not matched. `date` stays
    /// `YYYY-MM-DD`; `created_at` and `last_written_at` are ISO strings.
    pub(crate) fn to_json(&self) -> Value {
        let mut row = json!({
            "id": self.id,
            "page_id": self.page_id,
            "date": self.date,
            "source": self.source,
            "summary": self.summary,
            "detail": self.detail,
            "event_page_id": self.event_page_id,
            "created_at": iso(self.created_at_us),
        });
        if let Value::Object(map) = &mut row {
            self.receipt.extend_json(map);
            self.trust.extend_json(map);
        }
        row
    }
}

/// `TimelineInput`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct TimelineInput {
    pub date: Option<String>,
    pub source: Option<String>,
    pub summary: Option<String>,
    pub detail: Option<String>,
}

/// The options of `addTimelineEntry`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AddTimelineOptions {
    pub skip_existence_check: Option<bool>,
    pub source_id: Option<String>,
}

/// One `TimelineBatchInput` of `addTimelineEntriesBatch`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct TimelineBatchInput {
    pub slug: Option<String>,
    pub date: Option<String>,
    pub source: Option<String>,
    pub summary: Option<String>,
    pub detail: Option<String>,
    pub source_id: Option<String>,
}

/// `TimelineOpts` of `getTimeline`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TimelineOptions {
    pub limit: Option<i64>,
    pub source_id: Option<String>,
    pub source_ids: Option<Vec<String>>,
    pub after: Option<String>,
    pub before: Option<String>,
    /// `excludePrivate`: the page policy (`facts/privacy.rs` `page_hidden`) the TypeScript member
    /// reads from the rendered SQL; null reads every row.
    pub exclude_private: Option<PrivacyPolicy>,
    /// `hideSourceMentions`: hide an entry whose `source`, read as a slug of its page's source
    /// (one alias hop), names a page row the policy hides ([`source_mention_hidden`]).
    pub hide_source_mentions: Option<PrivacyPolicy>,
    /// A read-eligibility policy was given (`eligibility`): hide the rows `projectionEligibleSql`
    /// always hides.
    pub eligible_only: bool,
    /// The policy's `floor`: hide a row whose stored tier is below it (`trustFloorSql`).
    pub min_trust: Option<String>,
    /// The policy's `suppressFlagged`: hide an agent-written-or-lower row with an activation flag
    /// receipt (`activationSuppressedSql('timeline_entries', ..)`).
    pub suppress_flagged: bool,
    /// A raw `eligibility` value is refused; the TypeScript member sends `eligibleOnly` instead.
    pub eligibility: Option<Value>,
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400) => {
            29
        }
        _ => 28,
    }
}

/// Bytes the cast's field buffer holds for a date text: `MAXDATELEN`. Postgres writes each field of
/// the text without its whitespace into it, and one separator after each field but the last.
const MAX_DATE_BUFFER: usize = 128;

/// One or two ASCII digits at the front of `text`: their value and the text after them.
fn day_part(text: &[u8]) -> Option<(u32, &[u8])> {
    let len = text
        .iter()
        .take(2)
        .take_while(|d| d.is_ascii_digit())
        .count();
    let (digits, rest) = text.split_at(len);
    (len > 0).then(|| {
        (
            digits.iter().fold(0, |n, d| n * 10 + u32::from(d - b'0')),
            rest,
        )
    })
}

/// The `::date` cast this engine supports: `YYYY-MM-DD` out, `invalid_argument` otherwise. The
/// month and the day may be one digit (`2026-7-1`), as in the cast. Not read yet, so refused
/// (stricter, never another day): a day of three digits (`2026-07-001`) and a year of other than
/// four digits (`999-7-1`, `12026-7-1`), with the zone shapes `clock::read` names.
pub(crate) fn parse_date(text: &str) -> Result<String> {
    let syntax = || {
        StoreError::new(
            INVALID_ARGUMENT,
            format!("invalid input syntax for type date: \"{text}\""),
        )
    };
    // The cast trims ASCII whitespace only, and any of it may stand between the day and the time.
    let b = clock::trim(text.as_bytes());
    let time_mark = |m: u8| matches!(m, b'T' | b't') || clock::cast_space(m);
    if b.len() < 8 || !b[..4].iter().all(u8::is_ascii_digit) {
        return Err(syntax());
    }
    let year = b[..4]
        .iter()
        .fold(0u32, |n, d| n * 10 + u32::from(d - b'0'));
    let sep = b[4];
    let (month, rest) = match (sep, day_part(&b[5..])) {
        (b'-' | b'/', Some((month, rest))) if rest.first() == Some(&sep) => (month, &rest[1..]),
        _ => return Err(syntax()),
    };
    let Some((day, rest)) = day_part(rest) else {
        return Err(syntax());
    };
    if rest.first().is_some_and(|m| !time_mark(*m)) {
        return Err(syntax());
    }
    // The buffer test below counts a separator after each field; the bytes outside whitespace and
    // the `T` mark's separator are already a floor for it. A text past the buffer on that floor is
    // not a date, refused before its time is read, so a long fraction is never copied (G5).
    let marker = usize::from(rest.first().is_some_and(|m| matches!(m, b'T' | b't')));
    let solid = b.iter().filter(|c| !clock::cast_space(**c)).count();
    if solid + marker > MAX_DATE_BUFFER {
        return Err(syntax());
    }
    // What follows the day is read whole, as the cast reads it: a time, then an optional zone.
    let (clock, time_fields) = match rest.split_first() {
        Some((_, time)) => clock::read(clock::trim_start(time)),
        None => (clock::Clock::Time, 0),
    };
    if clock == clock::Clock::Syntax {
        return Err(syntax());
    }
    // The cast reads a text into a buffer of 128 bytes: its fields without whitespace, and a
    // separator after each but the last (the date, a `T`, the time, the zone). A longer text is not
    // a date, ahead of any range it fails.
    let fields = 1 + marker + time_fields;
    let held = solid + fields - 1;
    if held > MAX_DATE_BUFFER {
        return Err(syntax());
    }
    if clock == clock::Clock::Range
        || year == 0
        || !(1..=12).contains(&month)
        || day == 0
        || day > days_in_month(year, month)
    {
        return Err(StoreError::new(
            INVALID_ARGUMENT,
            format!("date/time field value out of range: \"{text}\""),
        ));
    }
    Ok(format!("{year:04}-{month:02}-{day:02}"))
}

/// Inserts the entry unless an equal one exists. True when it inserted.
///
/// The id is taken before the dedup check, as `INSERT .. ON CONFLICT DO NOTHING` takes the
/// serial's next value before it finds the conflict: a deduped add leaves the same gap in
/// the ids PGLite leaves, so the ids `getTimeline` returns match.
pub(crate) fn insert_entry(tx: &mut dyn KvWrite, mut record: TimelineRecord) -> Result<bool> {
    let dedup = record.dedup_key();
    record.id = next_id(tx, NEXT_TIMELINE_ID)?;
    // The trigger runs before `ON CONFLICT DO NOTHING` finds the conflict, so a deduped add to a guest source refuses too.
    let source = crate::guest_sources::page_source(&*tx, record.page_id)?;
    crate::guest_sources::guard_row(
        &*tx,
        crate::guest_sources::GuardTable::TimelineEntries,
        source.as_deref(),
        crate::guest_sources::GuardOp::Insert,
    )?;
    if tx.get(&dedup)?.is_some() {
        return Ok(false);
    }
    let record = receipt::stamp(None, &tier::stamp(None, &record)?)?;
    put_json(
        tx,
        &keys::timeline(record.page_id, &record.date, record.id),
        &record,
    )?;
    tx.put(&dedup, &record.id.to_be_bytes())?;
    raise_latest(tx, record.page_id, record.created_at_us)?;
    Ok(true)
}

/// Raises `G page_id` to `created_at_us` when it is newer than what `G` holds.
fn raise_latest(tx: &mut dyn KvWrite, page_id: u64, created_at_us: i64) -> Result<()> {
    let latest = keys::timeline_latest(page_id);
    let newer = match tx.get(&latest)? {
        Some(bytes) => latest_micros(&bytes).is_none_or(|old| created_at_us > old),
        None => true,
    };
    if newer {
        tx.put(&latest, &created_at_us.to_be_bytes())?;
    }
    Ok(())
}

/// The shadow follow (`seed/follow.rs`): removes the entry `id` of `page_id` on `date`, with its
/// dedup key, and sets the page's newest `created_at` to what the remaining entries hold. `false`
/// when there is no such entry.
pub(crate) fn remove_entry_by_id(
    tx: &mut dyn KvWrite,
    page_id: u64,
    date: &str,
    id: u64,
) -> Result<bool> {
    let Some(old) = crate::get_json::<TimelineRecord>(&*tx, &keys::timeline(page_id, date, id))?
    else {
        return Ok(false);
    };
    // The shadow follow copies the primary's marks, so this delete writes none.
    remove_entry_unmarked(tx, &old)?;
    recompute_latest(tx, page_id)?;
    Ok(true)
}

/// The next timeline entry id, from the same counter `addTimelineEntry` uses (the `serial`).
// timeline_queries (upsertEventProjection) is the first caller.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn next_entry_id(tx: &mut dyn KvWrite) -> Result<u64> {
    next_id(tx, NEXT_TIMELINE_ID)
}

/// The entry at `E page_id date id`, if there is one.
// timeline_queries (upsertEventProjection) is the first caller.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn read_entry(
    read: &dyn KvRead,
    page_id: u64,
    date: &str,
    id: u64,
) -> Result<Option<TimelineRecord>> {
    get_json(read, &keys::timeline(page_id, date, id))
}

/// Writes `new`, replacing `old` (the same entry as it was stored before) when given. Removes
/// `old`'s `E` key and its `D` key when that `D` key still points at `old.id`. Refuses with
/// `constraint_violation` when `new`'s `D` key points at another entry (the dedup unique index).
/// Writes `new`'s `E` and `D` keys and raises `G` of `new.page_id`; this path never lowers `G`.
/// `new` is stored with its trust and write receipt stamped (`tier::stamp`, `receipt::stamp`; `old`
/// is the update's preimage).
/// One exception lowers it: `deleteTimelineRows` (timeline_queries/site_reads.rs `reset_latest`)
/// resets `G` to the newest `created_at` of the rows left, or deletes it when no row is left. On a
/// refusal the caller returns the error, so the write transaction keeps nothing.
// timeline_queries (upsertEventProjection) is the first caller.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn put_entry(
    tx: &mut dyn KvWrite,
    old: Option<&TimelineRecord>,
    new: &TimelineRecord,
) -> Result<()> {
    if let Some(old) = old {
        tx.delete(&keys::timeline(old.page_id, &old.date, old.id))?;
        let dedup = old.dedup_key();
        if tx.get(&dedup)?.and_then(|b| keys::be8(&b)) == Some(old.id) {
            tx.delete(&dedup)?;
        }
    }
    let source = crate::guest_sources::page_source(&*tx, new.page_id)?;
    crate::guest_sources::guard_row(
        &*tx,
        crate::guest_sources::GuardTable::TimelineEntries,
        source.as_deref(),
        match old {
            None => crate::guest_sources::GuardOp::Insert,
            Some(old) => crate::guest_sources::GuardOp::Update {
                content_changed: (&old.summary, &old.detail, &old.date)
                    != (&new.summary, &new.detail, &new.date),
            },
        },
    )?;
    let dedup = new.dedup_key();
    if tx
        .get(&dedup)?
        .is_some_and(|bytes| keys::be8(&bytes) != Some(new.id))
    {
        return Err(StoreError::new(
            CONSTRAINT_VIOLATION,
            "duplicate key value violates unique constraint on timeline_entries (page_id, date, summary, source)",
        ));
    }
    let new = &receipt::stamp(old, &tier::stamp(old, new)?)?;
    put_json(tx, &keys::timeline(new.page_id, &new.date, new.id), new)?;
    tx.put(&dedup, &new.id.to_be_bytes())?;
    raise_latest(tx, new.page_id, new.created_at_us)
}

fn latest_micros(bytes: &[u8]) -> Option<i64> {
    Some(i64::from_be_bytes(bytes.try_into().ok()?))
}

/// The newest `created_at` of a page's timeline entries.
pub(crate) fn latest_entry_micros(read: &dyn KvRead, page_id: u64) -> Result<Option<i64>> {
    Ok(read
        .get(&keys::timeline_latest(page_id))?
        .and_then(|b| latest_micros(&b)))
}

/// Deletes one entry: its `E` key, and its `D` key when that still points at the entry (a later
/// entry that took the dedup slot keeps it). The page's `G` is not touched; call
/// `recompute_latest` once after the deletes of one statement. Before it goes, an owner-only entry
/// (by its own lineage or its page's) marks what was derived from it (v322's trigger on
/// `timeline_entries`).
pub(crate) fn remove_entry(tx: &mut dyn KvWrite, entry: &TimelineRecord) -> Result<()> {
    mark_entry_before_delete(tx, entry)?;
    remove_entry_unmarked(tx, entry)
}

/// `owner_only_marks::mark_row_before_delete` for one timeline entry.
pub(crate) fn mark_entry_before_delete(tx: &mut dyn KvWrite, entry: &TimelineRecord) -> Result<()> {
    crate::owner_only_marks::mark_row_before_delete(
        tx,
        "timeline_entries",
        entry.id,
        None,
        Some(entry.page_id),
    )
}

/// [`remove_entry`] without the owner-only mark (the shadow follow copies the primary's marks).
fn remove_entry_unmarked(tx: &mut dyn KvWrite, entry: &TimelineRecord) -> Result<()> {
    tx.delete(&keys::timeline(entry.page_id, &entry.date, entry.id))?;
    let dedup = entry.dedup_key();
    if tx.get(&dedup)?.and_then(|b| keys::be8(&b)) == Some(entry.id) {
        tx.delete(&dedup)?;
    }
    Ok(())
}

/// Sets `G page_id` to the newest `created_at` of the entries the page still has (event
/// projections included), and deletes it when none is left: after a delete the `stale` flag of
/// keyword search must compare with the rows that exist, as `max(created_at)` does.
pub(crate) fn recompute_latest(tx: &mut dyn KvWrite, page_id: u64) -> Result<()> {
    let mut newest: Option<i64> = None;
    let mut bad = None;
    scan_prefix(&*tx, &keys::timeline_prefix(page_id), false, &mut |_, v| {
        match serde_json::from_slice::<TimelineRecord>(v) {
            Ok(e) => newest = Some(newest.map_or(e.created_at_us, |n| n.max(e.created_at_us))),
            Err(e) => bad = Some(StoreError::from(e)),
        }
        bad.is_none()
    })?;
    if let Some(e) = bad {
        return Err(e);
    }
    let latest = keys::timeline_latest(page_id);
    match newest {
        Some(us) => tx.put(&latest, &us.to_be_bytes()),
        None => tx.delete(&latest),
    }
}

/// `ON DELETE CASCADE` of `timeline_entries.page_id`. Each entry is marked first when it is
/// owner-only, as the cascade fires v322's row trigger on every entry it deletes.
pub(crate) fn remove_page_timeline(tx: &mut dyn KvWrite, page_id: u64) -> Result<()> {
    for entry in crate::owner_only_marks::timeline_rows(&*tx, Some(page_id))? {
        mark_entry_before_delete(tx, &entry)?;
    }
    let mut doomed = Vec::new();
    for prefix in [
        keys::timeline_prefix(page_id),
        keys::timeline_dedup_prefix(page_id),
    ] {
        scan_prefix(&*tx, &prefix, false, &mut |k, _| {
            doomed.push(k.to_vec());
            true
        })?;
    }
    for key in doomed {
        tx.delete(&key)?;
    }
    tx.delete(&keys::timeline_latest(page_id))
}

/// `privateTimelineEventFilterForCaller(te)`: the entry is hidden when it is marked owner-only
/// (`ownerOnlyTimelineAllowedSql`, a seeded mark: `owner_only_marks.rs`). An entry with no event
/// page passes the rest. Otherwise its event page, read by id whatever its source or deleted
/// state (the SQL is an `EXISTS` on the id alone), must exist and pass the page policy.
pub(crate) fn event_visible(
    read: &dyn KvRead,
    entry: &TimelineRecord,
    policy: &PrivacyPolicy,
) -> Result<bool> {
    if policy.owner_only == OwnerOnlyForm::Fn
        && crate::owner_only::row_owner_only(read, policy.owner_only, "timeline_entries", entry.id)?
    {
        return Ok(false);
    }
    let Some(id) = entry.event_page_id else {
        return Ok(true);
    };
    match read_page_by_id(read, id)? {
        None => Ok(false),
        Some(event) => Ok(!page_hidden(read, &event, policy)?),
    }
}

/// The entries of one page that `keep` accepts, newest first, inside `[after, before]`, at most
/// `limit`. The filter runs before the limit, as a SQL `WHERE` does.
fn page_entries(
    read: &dyn KvRead,
    page_id: u64,
    after: Option<&str>,
    before: Option<&str>,
    limit: usize,
    keep: &dyn Fn(&TimelineRecord) -> Result<bool>,
) -> Result<Vec<TimelineRecord>> {
    let prefix = keys::timeline_prefix(page_id);
    let mut start = prefix.clone();
    if let Some(after) = after {
        start.extend_from_slice(after.as_bytes());
    }
    let end = match before {
        Some(before) => {
            let mut bound = prefix.clone();
            bound.extend_from_slice(before.as_bytes());
            prefix_end(&bound)
        }
        None => prefix_end(&prefix),
    }
    .unwrap_or_else(|| vec![0xFF; 64]);
    let mut rows = Vec::new();
    let mut failure = None;
    if limit > 0 && start < end {
        read.scan(&start, &end, true, &mut |_, v| {
            let step = serde_json::from_slice::<TimelineRecord>(v)
                .map_err(StoreError::from)
                .and_then(|row| Ok(if keep(&row)? { Some(row) } else { None }));
            match step {
                Ok(Some(row)) => rows.push(row),
                Ok(None) => {}
                Err(error) => {
                    failure = Some(error);
                    return false;
                }
            }
            rows.len() < limit
        })?;
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(rows),
    }
}

impl Store {
    /// `addTimelineEntry(slug, entry, opts)`: true when it inserted, false for a duplicate.
    /// `page_not_found` when the page does not exist, unless `skipExistenceCheck` (then false).
    pub fn add_timeline_entry(
        &self,
        slug: &str,
        entry: &TimelineInput,
        options: &AddTimelineOptions,
    ) -> Result<bool> {
        let source_id = options.source_id.as_deref().unwrap_or(DEFAULT_SOURCE);
        no_nul(
            "addTimelineEntry",
            &[
                ("slug", slug),
                ("sourceId", source_id),
                ("date", entry.date.as_deref().unwrap_or("")),
            ],
        )?;
        // Postgres folds the constant cast first, so a bad date fails even for a missing page.
        let date = entry.date.as_deref().map(parse_date).transpose()?;
        self.write(|tx| {
            let Some(page) = read_page(&*tx, source_id, slug)? else {
                if options.skip_existence_check == Some(true) {
                    return Ok(false);
                }
                return Err(missing("addTimelineEntry", "page", slug, source_id));
            };
            let Some(date) = date.clone() else {
                return Err(not_null("date"));
            };
            let Some(summary) = entry.summary.as_deref() else {
                return Err(not_null_summary());
            };
            insert_entry(
                tx,
                TimelineRecord {
                    id: 0,
                    page_id: page.id,
                    date,
                    source: clean(entry.source.as_deref().unwrap_or("")),
                    summary: clean(summary),
                    detail: clean(entry.detail.as_deref().unwrap_or("")),
                    event_page_id: None,
                    created_at_us: self.env.now_micros(),
                    receipt: TimelineReceipt::default(),
                    trust: TimelineTrust::default(),
                },
            )
        })
    }

    /// `readNewestTimelineEntryId(sourceId, slug, date, summary)`: the id of the newest entry of the
    /// page (deleted or not) on `date` whose summary is `summary`, event rows included; null when
    /// the page or such an entry is missing. A bad date fails, as the `$3::date` cast does.
    pub fn read_newest_timeline_entry_id(
        &self,
        source_id: &str,
        slug: &str,
        date: &str,
        summary: &str,
    ) -> Result<Option<u64>> {
        no_nul(
            "readNewestTimelineEntryId",
            &[
                ("sourceId", source_id),
                ("slug", slug),
                ("date", date),
                ("summary", summary),
            ],
        )?;
        let date = parse_date(date)?;
        let read = self.read()?;
        let Some(page) = read_page(&*read, source_id, slug)? else {
            return Ok(None);
        };
        let rows = page_entries(&*read, page.id, Some(&date), Some(&date), 1, &|row| {
            Ok(row.summary == summary)
        })?;
        Ok(rows.first().map(|row| row.id))
    }

    /// `addTimelineEntriesBatch`: rows whose page is missing or soft-deleted are skipped. Returns
    /// the number of entries inserted. One bad row fails the whole batch.
    pub fn add_timeline_entries_batch(&self, entries: &[TimelineBatchInput]) -> Result<u64> {
        for entry in entries {
            no_nul(
                "addTimelineEntriesBatch",
                &[
                    ("slug", entry.slug.as_deref().unwrap_or("")),
                    ("date", entry.date.as_deref().unwrap_or("")),
                    ("source_id", entry.source_id.as_deref().unwrap_or("")),
                ],
            )?;
        }
        self.write(|tx| {
            let now = self.env.now_micros();
            let mut inserted = 0u64;
            for entry in entries {
                let source_id = entry
                    .source_id
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| DEFAULT_SOURCE.into());
                let Some(slug) = entry.slug.as_deref() else {
                    continue;
                };
                let Some(page) =
                    read_page(&*tx, &source_id, slug)?.filter(|p| p.deleted_at_us.is_none())
                else {
                    continue;
                };
                let date = match entry.date.as_deref() {
                    Some(text) => parse_date(text)?,
                    None => return Err(not_null("date")),
                };
                let Some(summary) = entry.summary.as_deref() else {
                    return Err(not_null_summary());
                };
                let record = TimelineRecord {
                    id: 0,
                    page_id: page.id,
                    date,
                    source: clean(entry.source.as_deref().unwrap_or("")),
                    summary: clean(summary),
                    detail: clean(entry.detail.as_deref().unwrap_or("")),
                    event_page_id: None,
                    created_at_us: now,
                    receipt: TimelineReceipt::default(),
                    trust: TimelineTrust::default(),
                };
                if insert_entry(tx, record)? {
                    inserted += 1;
                }
            }
            Ok(inserted)
        })
    }

    /// `getTimeline(slug, opts)`: newest first (`date DESC, id DESC`), `limit` rows (0 or absent
    /// means 100). Soft-deleted pages keep their timeline readable, as in PGLite. Under
    /// `excludePrivate` a page the policy hides reads no rows (`privatePagesFilterForCaller(p)`),
    /// and an entry drops when its event page is hidden ([`event_visible`]).
    pub fn get_timeline(&self, slug: &str, options: &TimelineOptions) -> Result<Vec<Value>> {
        if options.eligibility.as_ref().is_some_and(|v| !v.is_null()) {
            return Err(StoreError::new(
                INVALID_ARGUMENT,
                "getTimeline: the eligibility option is not supported by the rust engine",
            ));
        }
        // The after and before bounds are cast with `::date` like the slug's text: a NUL byte in either is text Postgres cannot
        // hold (22021), ahead of the date it would be (Gemini round 8 G4).
        no_nul(
            "getTimeline",
            &[
                ("slug", slug),
                ("after", options.after.as_deref().unwrap_or("")),
                ("before", options.before.as_deref().unwrap_or("")),
            ],
        )?;
        let limit = match options.limit {
            None | Some(0) => 100,
            Some(n) if n < 0 => {
                return Err(StoreError::new(
                    INVALID_ARGUMENT,
                    "LIMIT must not be negative",
                ));
            }
            Some(n) => usize::try_from(n).unwrap_or(usize::MAX),
        };
        let bound = |v: &Option<String>| -> Result<Option<String>> {
            match v.as_deref().filter(|s| !s.is_empty()) {
                Some(text) => parse_date(text).map(Some),
                None => Ok(None),
            }
        };
        let after = bound(&options.after)?;
        let before = bound(&options.before)?;
        let trust = TrustPolicy::parse(options.min_trust.as_deref(), options.suppress_flagged)?;
        let read = self.read()?;
        let owner_only = match &options.exclude_private {
            Some(_) => Some(OwnerOnlySources::read(&*read)?),
            None => None,
        };
        let mut rows = Vec::new();
        for source in scope_sources(&*read, &options.source_id, &options.source_ids)? {
            if let Some(page) = read_page(&*read, &source, slug)?
                && page_visible(&*read, &page, &options.exclude_private)?
                && (!options.eligible_only || eligible_page(&page))
            {
                let keep = |row: &TimelineRecord| -> Result<bool> {
                    if !trust.admits(&*read, "timeline_entries", row.id, row.trust.tier())?
                        || crate::generations::timeline_hidden_by_rederive(
                            &*read,
                            row.id,
                            row.page_id,
                            row.event_page_id,
                        )?
                    {
                        return Ok(false);
                    }
                    if let Some(policy) = &options.hide_source_mentions
                        && source_mention_hidden(&*read, &page.source_id, &row.source, policy)?
                    {
                        return Ok(false);
                    }
                    match (&options.exclude_private, &owner_only) {
                        // `privateTimelineEventFilterForCaller(te)`: the event page, then the row's own owner-only
                        // test (`ownerOnlyTimelineAllowedSql`), so a row derived from an owner-only row drops.
                        (Some(policy), Some(sources)) => Ok(event_visible(&*read, row, policy)?
                            && !sources.row_hidden(
                                &*read,
                                policy.owner_only,
                                "timeline_entries",
                                row.id,
                            )?),
                        _ => Ok(true),
                    }
                };
                rows.extend(page_entries(
                    &*read,
                    page.id,
                    after.as_deref(),
                    before.as_deref(),
                    limit,
                    &keep,
                )?);
            }
        }
        rows.sort_by(|a, b| (&b.date, b.id).cmp(&(&a.date, a.id)));
        rows.truncate(limit);
        Ok(rows.iter().map(TimelineRecord::to_json).collect())
    }
}

/// `sourceMentionVisibleSql` (engine-sql/timeline.ts): an entry's `source`, read as a slug of
/// `source_id` after one `slug_aliases` hop, names a page row (live or soft-deleted) that `policy`
/// hides. An empty source hides nothing.
pub(crate) fn source_mention_hidden(
    read: &dyn KvRead,
    source_id: &str,
    source: &str,
    policy: &PrivacyPolicy,
) -> Result<bool> {
    if source.is_empty() {
        return Ok(false);
    }
    match read_page_through_alias(read, source_id, source)? {
        Some(page) => page_hidden(read, &page, policy),
        None => Ok(false),
    }
}

/// The page part of `projectionEligibleSql('timeline_entries', 'te', ..)` (the row part, `floor`
/// and `suppressFlagged`, is the `TrustPolicy` of `get_timeline`). Every row of `getTimeline` hangs on `page` (`te.page_id = p.id`), so a
/// soft-deleted page, or a page whose frontmatter has a `quarantine` key (any value), hides all of its
/// rows. The third clause, a row a purge marked in `needs_rederive` (`generations/needs_rederive.rs`),
/// is checked per row by `get_timeline`.
pub(crate) fn eligible_page(page: &PageRecord) -> bool {
    page.deleted_at_us.is_none() && !page.frontmatter.contains_key("quarantine")
}

/// Whether the page policy, when there is one, lets `page` read.
fn page_visible(
    read: &dyn KvRead,
    page: &PageRecord,
    policy: &Option<PrivacyPolicy>,
) -> Result<bool> {
    match policy {
        Some(policy) => Ok(!page_hidden(read, page, policy)?),
        None => Ok(true),
    }
}

fn not_null(column: &str) -> StoreError {
    StoreError::new(
        crate::error::CONSTRAINT_VIOLATION,
        format!(
            "null value in column \"{column}\" of relation \"timeline_entries\" violates not-null constraint"
        ),
    )
}

fn not_null_summary() -> StoreError {
    not_null("summary")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pages::{PageInput, PutPageOptions};

    fn page(store: &Store, slug: &str) -> u64 {
        let input = PageInput {
            page_type: "note".into(),
            title: slug.into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        store
            .put_page(slug, &input, &PutPageOptions::default())
            .unwrap();
        read_page(&*store.read().unwrap(), DEFAULT_SOURCE, slug)
            .unwrap()
            .unwrap()
            .id
    }

    /// The `::date` cast reads the whole text: a time after the day must be a time, and anything
    /// else after it is refused as Postgres refuses it (`invalid input syntax for type date`).
    #[test]
    fn parse_date_reads_the_whole_text_and_refuses_a_suffix_that_is_not_a_time() {
        for (text, day) in [
            ("2026-07-01", "2026-07-01"),
            ("  2026-07-01  ", "2026-07-01"),
            ("2026/07/01", "2026-07-01"),
            ("2026-07-01 12:00", "2026-07-01"),
            ("2026-07-01 12:00:00", "2026-07-01"),
            ("2026-07-01T12:00:00", "2026-07-01"),
            ("2026-07-01T12:00:00.123456", "2026-07-01"),
            ("2026-07-01T12:00:00Z", "2026-07-01"),
            ("2026-07-01 12:00:00+05:30", "2026-07-01"),
            ("2026-07-01 12:00:00 -0800", "2026-07-01"),
            ("2026-07-01 12:00:00-08", "2026-07-01"),
            ("2026-07-01 12:00:60", "2026-07-01"),
            ("2026-07-01 24:00:00", "2026-07-01"),
        ] {
            assert_eq!(parse_date(text).unwrap(), day, "{text:?}");
        }
        for text in [
            "2026-07-01 gibberish",
            "2026-07-01 12:00:00 gibberish",
            "2026-07-01T",
            "2026-07-01 12",
            "2026-07-01 12:00:00Zjunk",
            "2026-07-01 12:00:00.x",
            "2026-07-01 12:00:00+",
            "2026-07-01 12:00:00+24",
            "2026-07-01 12:00:00+05:3",
            "2026-07-01 \u{e9}",
            "2026-07-01 12:00:00 \u{754c}",
            "2026-07-01 25:00:00",
            "2026-07-01 12:60:00",
            "2026-07-01 12:00:61",
            "2026-07-01 24:00:01",
            "2026-07-01 24:01:00",
            "2026-02-30 12:00:00",
        ] {
            let error = parse_date(text).unwrap_err();
            assert_eq!(error.code, INVALID_ARGUMENT, "{text:?}");
        }
    }

    /// The cast trims and splits on ASCII whitespace only (space, tab, newline, vertical tab, form
    /// feed, carriage return), and any run of it may stand between the fields. A non-ASCII space
    /// (U+00A0, U+0085, U+3000, U+FEFF) is not whitespace to the cast, so the text is refused. It
    /// also reads a lower-case `t` before the time, a one-digit zone hour and zone seconds.
    #[test]
    fn parse_date_trims_and_splits_on_ascii_whitespace_only_as_the_cast_does() {
        for text in [
            " 2026-07-01 ",
            "\t2026-07-01\n",
            "\u{0b}2026-07-01\u{0c}",
            "\r2026-07-01",
            "2026-07-01\t12:00",
            "2026-07-01\n12:00",
            "2026-07-01 12:00  +05:30",
            "2026-07-01 12:00\t+05:30",
            "2026-07-01 12:00:00.5   -0330",
            "2026-07-01 12:00 \u{0b} Z ",
            "2026-07-01t12:00",
            "2026-07-01 12:00 +5",
            "2026-07-01 12:00+5",
            "2026-07-01 12:00 -9:30",
            "2026-07-01 12:00 +05:30:15",
            "2026-07-01 12:00 +5:30:15",
            "2026-07-01 12:00  +15:59:59",
            "2026-07-01T12:00:00 -05",
        ] {
            assert_eq!(parse_date(text).unwrap(), "2026-07-01", "{text:?}");
        }
        for text in [
            "\u{a0}2026-07-01",
            "2026-07-01\u{85}",
            "2026-07-01\u{3000}",
            "\u{feff}2026-07-01",
            "2026-07-01 12:00\u{a0}+05:30",
            "2026-07-01\u{a0}12:00",
            "2026-07-01 12:00  +16:00",
            "2026-07-01 12:00  +05:30 junk",
            "2026-07-01x12:00",
            "2026-07-01 12:00 +05:30:60",
            "2026-07-01 12:00 +16",
            "2026-07-01 12:00 +15:60",
            "2026-07-01 12:00 +05:30:15.5",
        ] {
            let error = parse_date(text).unwrap_err();
            assert_eq!(error.code, INVALID_ARGUMENT, "{text:?}");
        }
    }

    /// Zone shapes Postgres reads that this engine does not read yet, so it refuses them
    /// (stricter, never a different day): a one-digit minute or second (`+5:3`, `+05:30:5`), a
    /// trailing colon (`+05:30:`), a three-digit offset (`+123`), a space after the sign
    /// (`+ 05:30`) and a named zone (`UTC`, `EST`, `America/New_York`).
    #[test]
    fn parse_date_refuses_the_zone_shapes_it_does_not_read_yet() {
        for text in [
            "2026-07-01 12:00 +5:3",
            "2026-07-01 12:00 +05:30:5",
            "2026-07-01 12:00 +05:30:",
            "2026-07-01 12:00 +123",
            "2026-07-01 12:00 + 05:30",
            "2026-07-01 12:00 UTC",
            "2026-07-01 12:00 America/New_York",
        ] {
            let error = parse_date(text).unwrap_err();
            assert_eq!(error.code, INVALID_ARGUMENT, "{text:?}");
        }
    }

    /// The kind of refusal `parse_date` gave: `syntax` (`invalid input syntax for type date`, SQLSTATE
    /// 22007) or `range` (`date/time field value out of range`, 22008).
    fn refusal(text: &str) -> &'static str {
        let error = parse_date(text).unwrap_err();
        assert_eq!(error.code, INVALID_ARGUMENT, "{text:?}");
        if error.message.contains("invalid input syntax for type date") {
            "syntax"
        } else if error.message.contains("out of range") {
            "range"
        } else {
            panic!("{text:?}: {}", error.message)
        }
    }

    /// The cast rounds the fraction to microseconds first (a double times a million, ties to even,
    /// so `.0000005` is zero and `.0000015` is two), then holds the time of day to 24:00:00 exactly:
    /// 23:59:60 reads, 23:59:60.5 does not, 12:00:60.5 does, 24:00:00.0000004 reads, and
    /// 24:00:00.0000006 does not. Every text here was run against Postgres 17.
    #[test]
    fn parse_date_rounds_the_fraction_to_microseconds_and_bounds_the_time_of_day_at_24_hours() {
        for text in [
            "2026-07-01 24:00:00.0000004",
            "2026-07-01 24:00:00.0000005",
            "2026-07-01T24:00:00.0000004Z",
            "2026-07-01 24:00:00.0000005 +05:30",
            "2026-07-01 24:00:00.0000000000000000000001",
            "2026-07-01 23:59:60",
            "2026-07-01 23:59:60.0",
            "2026-07-01 23:59:60.0000004",
            "2026-07-01 23:59:60.0000005",
            "2026-07-01 23:58:60.5",
            "2026-07-01 12:00:60.5 +05:30",
            "2026-07-01 12:59:60.9999996",
            "2026-07-01 23:59:59.9999996",
            "2026-07-01 23:59:59.9999995",
            "2026-07-01 12:00:00.5555555",
            "2026-07-01 12:00:00.",
        ] {
            assert_eq!(parse_date(text).unwrap(), "2026-07-01", "{text:?}");
        }
        for text in [
            "2026-07-01 23:59:60.5",
            "2026-07-01 23:59:60.5 -05",
            "2026-07-01 23:59:60.0000006",
            "2026-07-01 23:59:60.9999996",
            "2026-07-01 24:00:00.5",
            "2026-07-01 24:00:00.0000006",
            "2026-07-01 24:00:00.0000015",
            "2026-07-01 24:00:00.9999996",
            "2026-07-01 24:00:60",
            "2026-07-01 24:01:00",
            "2026-07-01 12:00:61",
        ] {
            assert_eq!(refusal(text), "range", "{text:?}");
        }
    }

    /// The cast reads a text through a 129-byte field buffer: the text without its whitespace plus
    /// one separator per field after the first (the date, a `T`, the time, a zone) must fit 128
    /// bytes, or it is not a date (`22007`) ahead of any range it would also fail. Whitespace is
    /// never in the buffer. Boundaries run against Postgres 17.
    #[test]
    fn parse_date_refuses_a_text_past_the_cast_field_buffer_as_not_a_date() {
        let zeros = |n: usize| "0".repeat(n);
        for text in [
            format!("2026-07-01 12:00:00.{}", zeros(108)),
            format!("2026-07-01T12:00:00.{}", zeros(106)),
            format!("2026-07-01 12:00:00.{} +05:30", zeros(101)),
            format!("2026-07-01 12:00:00.{}Z", zeros(106)),
            format!("2026-07-01T12:00:00.{} -0530", zeros(100)),
            format!("   2026-07-01 \t  12:00:00.{}    ", zeros(108)),
            format!("2026/07/01 12:00:00.{}", zeros(108)),
            format!("2026-7-1 12:00:00.{}", zeros(110)),
        ] {
            assert_eq!(
                parse_date(&text).unwrap(),
                "2026-07-01",
                "{} bytes",
                text.len()
            );
        }
        for text in [
            format!("2026-07-01 12:00:00.{}", zeros(109)),
            format!("2026-07-01T12:00:00.{}", zeros(107)),
            format!("2026-07-01 12:00:00.{} +05:30", zeros(102)),
            format!("2026-07-01 12:00:00.{}Z", zeros(107)),
            format!("2026-07-01T12:00:00.{} -0530", zeros(101)),
            format!("   2026-07-01 \t  12:00:00.{}    ", zeros(109)),
            format!("2026/07/01 12:00:00.{}", zeros(109)),
            format!("2026-7-1 12:00:00.{}", zeros(111)),
            format!("2026-07-01 12:{}", zeros(115)),
            format!("2026-07-01 12:00:00.{}", zeros(300)),
            format!("2026-02-30 25:00:00.{}", zeros(109)),
        ] {
            assert_eq!(refusal(&text), "syntax", "{} bytes", text.len());
        }
    }

    /// Gemini round 8 G5: a text whose bytes outside whitespace already pass the cast's buffer is
    /// refused as not a date before its time is read, so a long fraction is never copied into a
    /// float's text (`micros` does not run). A text within the buffer still reads its fraction. (A
    /// text at the edge, `12:00:00.` and 109 zeros, is still refused as the buffer test above pins,
    /// after a fraction of at most 128 digits is read.)
    #[test]
    fn parse_date_refuses_a_text_past_the_buffer_before_it_reads_the_fraction() {
        let calls = || clock::MICROS_CALLS.with(std::cell::Cell::get);
        let zeros = |n: usize| "0".repeat(n);
        for text in [
            format!("2026-07-01 12:00:00.{}", zeros(111)),
            format!("2026-07-01T12:00:00.{}", zeros(110)),
            format!("2026-07-01 12:00:00.{}", zeros(300)),
            format!("2026-07-01 12:00:00.{}", zeros(100_000)),
            format!("2026-02-30 25:00:00.{}", zeros(111)),
            format!("   2026-07-01 \t  12:00:00.{}    ", zeros(200)),
        ] {
            let before = calls();
            assert_eq!(refusal(&text), "syntax", "{} bytes", text.len());
            assert_eq!(calls(), before, "{} bytes: the fraction was read", text.len());
        }
        let before = calls();
        assert_eq!(
            parse_date(&format!("2026-07-01 12:00:00.{}", zeros(108))).unwrap(),
            "2026-07-01"
        );
        assert_eq!(calls(), before + 1, "a text within the buffer reads its fraction");
    }

    /// A month or day of one digit reads as the cast reads it. Postgres reads more shapes than this
    /// (`2026-07-001`, a day of three digits, and a year of three or five digits); those stay
    /// refused here (stricter, never another day): the known date limits, with the zone limits.
    #[test]
    fn parse_date_reads_a_month_or_day_of_one_digit() {
        for (text, day) in [
            ("2026-7-1", "2026-07-01"),
            ("2026-7-01", "2026-07-01"),
            ("2026-07-1", "2026-07-01"),
            ("2026/7/1", "2026-07-01"),
            ("2026/10/4", "2026-10-04"),
            ("  2026-9-3  ", "2026-09-03"),
            ("2026-7-1 12:00", "2026-07-01"),
            ("2026-7-1T12:00:00Z", "2026-07-01"),
            ("2026-7-1\t12:00:00.5 +5", "2026-07-01"),
            ("2026-7-1 24:00:00.0000004", "2026-07-01"),
            ("2028-2-29", "2028-02-29"),
        ] {
            assert_eq!(parse_date(text).unwrap(), day, "{text:?}");
        }
        for text in [
            "2026-0-1",
            "2026-13-1",
            "2026-1-0",
            "2026-2-30",
            "2026-2-29",
            "2026-1-1 25:00",
            "2026-7-1 23:59:60.5",
            "0000-7-1",
        ] {
            assert_eq!(refusal(text), "range", "{text:?}");
        }
        for text in [
            "2026-7-",
            "2026-7",
            "2026--1",
            "2026-7-1x",
            "2026-7-1 gibberish",
            "2026-7/1",
            "2026/7-1",
            "2026-007-01",
            "2026-123-1",
            "2026-7-123",
        ] {
            assert_eq!(refusal(text), "syntax", "{text:?}");
        }
    }

    /// Date shapes Postgres reads that this engine does not read yet, so it refuses them (stricter,
    /// never a different day): a day of three digits (`2026-07-001`), a year of three or five digits
    /// (`999-7-1`, `12026-7-1`), and the other limits named with the zone shapes above.
    #[test]
    fn parse_date_refuses_the_date_shapes_it_does_not_read_yet() {
        for text in ["2026-07-001", "999-7-1", "12026-7-1", "026-7-1"] {
            assert_eq!(refusal(text), "syntax", "{text:?}");
        }
    }

    /// A NUL byte in the date refuses as text Postgres cannot hold (`22021`) from both entry points
    /// that cast one date, ahead of the date it would be, as the batch add refuses it.
    #[test]
    fn a_date_with_a_nul_byte_refuses_as_text_postgres_cannot_hold() {
        let store = crate::test_support::store();
        page(&store, "a");
        for date in [
            "2026-07-01\0",
            "2026-07-01 12:00\0",
            "\x002026-07-01",
            "not a date\0",
            "2026-02-30\0",
        ] {
            let input = TimelineInput {
                date: Some(date.into()),
                source: None,
                summary: Some("one".into()),
                detail: None,
            };
            let added = store
                .add_timeline_entry("a", &input, &AddTimelineOptions::default())
                .unwrap_err();
            let read = store
                .read_newest_timeline_entry_id(DEFAULT_SOURCE, "a", date, "one")
                .unwrap_err();
            let batch = store
                .add_timeline_entries_batch(&[TimelineBatchInput {
                    slug: Some("a".into()),
                    date: Some(date.into()),
                    summary: Some("one".into()),
                    ..TimelineBatchInput::default()
                }])
                .unwrap_err();
            for error in [added, read, batch] {
                assert_eq!(error.code, INVALID_ARGUMENT, "{date:?}");
                assert!(
                    error.message.contains("date must not contain a NUL byte"),
                    "{date:?}: {}",
                    error.message
                );
            }
        }
        assert!(entries(&store, "a").is_empty());
    }

    fn entry(id: u64, page_id: u64, date: &str, summary: &str, at: i64) -> TimelineRecord {
        TimelineRecord {
            id,
            page_id,
            date: date.into(),
            source: "s".into(),
            summary: summary.into(),
            detail: String::new(),
            event_page_id: None,
            created_at_us: at,
            receipt: TimelineReceipt::default(),
            trust: TimelineTrust::default(),
        }
    }

    fn entries(store: &Store, slug: &str) -> Vec<Value> {
        store
            .get_timeline(slug, &TimelineOptions::default())
            .unwrap()
    }

    #[test]
    fn put_entry_writes_reads_and_replaces_an_entry() {
        let store = crate::test_support::store();
        let a = page(&store, "a");
        let first = store
            .write(|tx| {
                let id = next_entry_id(tx)?;
                put_entry(tx, None, &entry(id, a, "2026-01-02", "one", 10))?;
                Ok(id)
            })
            .unwrap();
        let stored = read_entry(&*store.read().unwrap(), a, "2026-01-02", first)
            .unwrap()
            .unwrap();
        assert_eq!(stored.summary, "one");
        assert_eq!(entries(&store, "a").len(), 1);

        // Move the entry to another date and summary; the old keys go.
        let moved = entry(first, a, "2026-03-04", "two", 20);
        store
            .write(|tx| put_entry(tx, Some(&stored), &moved))
            .unwrap();
        let read = store.read().unwrap();
        assert!(
            read_entry(&*read, a, "2026-01-02", first)
                .unwrap()
                .is_none()
        );
        assert!(read.get(&stored.dedup_key()).unwrap().is_none());
        assert_eq!(
            read.get(&moved.dedup_key()).unwrap(),
            Some(first.to_be_bytes().to_vec())
        );
        assert_eq!(latest_entry_micros(&*read, a).unwrap(), Some(20));
        let listed = entries(&store, "a");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["summary"], "two");

        // An older created_at does not lower G.
        let older = entry(first, a, "2026-03-04", "two", 5);
        store
            .write(|tx| put_entry(tx, Some(&moved), &older))
            .unwrap();
        assert_eq!(
            latest_entry_micros(&*store.read().unwrap(), a).unwrap(),
            Some(20)
        );
    }

    #[test]
    fn put_entry_refuses_a_duplicate_and_keeps_nothing() {
        let store = crate::test_support::store();
        let a = page(&store, "a");
        let entry_input = TimelineInput {
            date: Some("2026-01-02".into()),
            source: Some("s".into()),
            summary: Some("one".into()),
            detail: None,
        };
        assert!(
            store
                .add_timeline_entry("a", &entry_input, &AddTimelineOptions::default())
                .unwrap()
        );
        let error = store
            .write(|tx| {
                let id = next_entry_id(tx)?;
                put_entry(tx, None, &entry(id, a, "2026-01-02", "one", 10))
            })
            .unwrap_err();
        assert_eq!(error.code, CONSTRAINT_VIOLATION);
        assert_eq!(entries(&store, "a").len(), 1);
    }

    #[test]
    fn put_entry_keeps_a_dedup_key_that_points_at_another_entry() {
        let store = crate::test_support::store();
        let a = page(&store, "a");
        let (x, y) = store
            .write(|tx| {
                let x = entry(next_entry_id(tx)?, a, "2026-01-02", "one", 10);
                put_entry(tx, None, &x)?;
                // `y` is a stale copy whose dedup key is `x`'s.
                let y = entry(next_entry_id(tx)?, a, "2026-01-02", "one", 10);
                Ok((x, y))
            })
            .unwrap();
        store
            .write(|tx| put_entry(tx, Some(&y), &entry(y.id, a, "2026-05-06", "other", 10)))
            .unwrap();
        let read = store.read().unwrap();
        assert_eq!(
            read.get(&x.dedup_key()).unwrap(),
            Some(x.id.to_be_bytes().to_vec())
        );
        assert_eq!(entries(&store, "a").len(), 2);
    }

    #[test]
    fn remove_entry_keeps_a_dedup_key_that_points_elsewhere_and_recompute_follows_the_rows() {
        let store = crate::test_support::store();
        let a = page(&store, "a");
        let (x, y) = store
            .write(|tx| {
                let x = entry(next_entry_id(tx)?, a, "2026-01-02", "one", 10);
                put_entry(tx, None, &x)?;
                let y = entry(next_entry_id(tx)?, a, "2026-03-04", "two", 30);
                put_entry(tx, None, &y)?;
                Ok((x, y))
            })
            .unwrap();
        // Another entry took x's dedup slot: removing x leaves the slot with its owner.
        store
            .write(|tx| {
                tx.put(&x.dedup_key(), &y.id.to_be_bytes())?;
                remove_entry(tx, &x)?;
                recompute_latest(tx, a)
            })
            .unwrap();
        let read = store.read().unwrap();
        assert!(read_entry(&*read, a, "2026-01-02", x.id).unwrap().is_none());
        assert_eq!(
            read.get(&x.dedup_key()).unwrap(),
            Some(y.id.to_be_bytes().to_vec())
        );
        assert_eq!(latest_entry_micros(&*read, a).unwrap(), Some(30));
        drop(read);

        // The newest entry goes: G falls back to the newest row that is left, then disappears.
        let z = store
            .write(|tx| {
                let z = entry(next_entry_id(tx)?, a, "2026-05-06", "three", 20);
                put_entry(tx, None, &z)?;
                remove_entry(tx, &y)?;
                recompute_latest(tx, a)?;
                Ok(z)
            })
            .unwrap();
        let read = store.read().unwrap();
        assert!(read.get(&y.dedup_key()).unwrap().is_none());
        assert_eq!(latest_entry_micros(&*read, a).unwrap(), Some(20));
        drop(read);
        store
            .write(|tx| {
                remove_entry(tx, &z)?;
                recompute_latest(tx, a)
            })
            .unwrap();
        assert_eq!(
            latest_entry_micros(&*store.read().unwrap(), a).unwrap(),
            None
        );
    }

    #[test]
    fn exclude_private_hides_a_private_page_and_an_entry_whose_event_page_in_another_source_is_private()
     {
        let store = crate::test_support::store();
        let alt: crate::sources::SourceInput =
            serde_json::from_value(json!({"id": "alt", "name": "alt"})).unwrap();
        store.upsert_source(&alt).unwrap();
        let put = |slug: &str, source: &str, frontmatter: Value| -> u64 {
            let input: PageInput = serde_json::from_value(json!({
                "type": "note", "title": slug, "compiled_truth": "body", "frontmatter": frontmatter,
            }))
            .unwrap();
            let options: PutPageOptions =
                serde_json::from_value(json!({"sourceId": source})).unwrap();
            store.put_page(slug, &input, &options).unwrap()["id"]
                .as_u64()
                .unwrap()
        };
        let depth = put("people/a", "default", json!({}));
        let private = put("people/b", "default", json!({"visibility": "private"}));
        let foreign_private = put("events/x", "alt", json!({"visibility": "private"}));
        let foreign_open = put("events/y", "alt", json!({}));
        store
            .write(|tx| {
                for (page_id, event, date, summary) in [
                    (depth, None, "2026-01-01", "plain"),
                    (
                        depth,
                        Some(foreign_private),
                        "2026-01-02",
                        "foreign private event",
                    ),
                    (
                        depth,
                        Some(foreign_open),
                        "2026-01-03",
                        "foreign open event",
                    ),
                    (depth, Some(999_999), "2026-01-04", "missing event page"),
                    (private, None, "2026-01-01", "private page"),
                ] {
                    let id = next_entry_id(tx)?;
                    let mut row = entry(id, page_id, date, summary, 1);
                    row.event_page_id = event;
                    put_entry(tx, None, &row)?;
                }
                Ok(())
            })
            .unwrap();
        let summaries = |slug: &str, options: Value| -> Vec<Value> {
            let options: TimelineOptions = serde_json::from_value(options).unwrap();
            store
                .get_timeline(slug, &options)
                .unwrap()
                .iter()
                .map(|row| row["summary"].clone())
                .collect()
        };
        let policy = json!({"honorAliases": true, "entityPrivacy": true, "ownerOnly": "fn"});
        assert_eq!(summaries("people/a", json!({})).len(), 4);
        // The event page is judged by id: a read scoped to `default` still hides the private event
        // page in `alt`, and an entry whose event page is gone fails the EXISTS.
        for options in [
            json!({"excludePrivate": policy}),
            json!({"sourceId": "default", "excludePrivate": policy}),
        ] {
            assert_eq!(
                summaries("people/a", options),
                vec![json!("foreign open event"), json!("plain")]
            );
        }
        // The filter runs before the limit.
        assert_eq!(
            summaries("people/a", json!({"limit": 1, "excludePrivate": policy})),
            vec![json!("foreign open event")]
        );
        assert_eq!(summaries("people/b", json!({})).len(), 1);
        assert!(summaries("people/b", json!({"excludePrivate": policy})).is_empty());
        // Eligibility still refuses.
        let options: TimelineOptions =
            serde_json::from_value(json!({"eligibility": {"x": 1}})).unwrap();
        assert!(store.get_timeline("people/a", &options).is_err());
    }

    #[test]
    fn eligible_only_hides_the_rows_of_a_soft_deleted_or_quarantined_page() {
        let store = crate::test_support::store();
        let put = |slug: &str, frontmatter: Value| -> u64 {
            let input: PageInput = serde_json::from_value(json!({
                "type": "note", "title": slug, "compiled_truth": "body", "frontmatter": frontmatter,
            }))
            .unwrap();
            store
                .put_page(slug, &input, &PutPageOptions::default())
                .unwrap()["id"]
                .as_u64()
                .unwrap()
        };
        let open = put("people/open", json!({}));
        let gone = put("people/gone", json!({}));
        let held = put("people/held", json!({"quarantine": false}));
        store
            .write(|tx| {
                for (page_id, summary) in [(open, "open"), (gone, "gone"), (held, "held")] {
                    let id = next_entry_id(tx)?;
                    put_entry(tx, None, &entry(id, page_id, "2026-01-01", summary, 1))?;
                }
                Ok(())
            })
            .unwrap();
        store.soft_delete_page("people/gone", None).unwrap();
        let count = |slug: &str, eligible_only: bool| -> usize {
            let options: TimelineOptions =
                serde_json::from_value(json!({"eligibleOnly": eligible_only})).unwrap();
            store.get_timeline(slug, &options).unwrap().len()
        };
        for slug in ["people/open", "people/gone", "people/held"] {
            assert_eq!(count(slug, false), 1, "{slug}");
        }
        assert_eq!(count("people/open", true), 1);
        assert_eq!(count("people/gone", true), 0);
        assert_eq!(count("people/held", true), 0);
    }

    /// `privateTimelineEventFilterForCaller(te)` ends with the row's own owner-only test
    /// (`ownerOnlyTimelineAllowedSql`): under the function form, a row on an open page whose recorded
    /// inputs reach an owner-only page drops, and a plain row on the same page stays. The closed form
    /// hides the page itself; with no policy, or the owner's (`off`), both rows read.
    #[test]
    fn get_timeline_hides_a_row_derived_from_an_owner_only_page() {
        use crate::facts::OwnerOnlyForm;
        use crate::sources::SourceInput;
        let store = crate::test_support::store();
        let source: SourceInput =
            serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))
                .unwrap();
        store.upsert_source(&source).unwrap();
        let vault_input = PageInput {
            page_type: "note".into(),
            title: "vault".into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        let vault_options = PutPageOptions {
            source_id: Some("vault".into()),
            ..PutPageOptions::default()
        };
        store
            .put_page("notes/vault", &vault_input, &vault_options)
            .unwrap();
        let vault = read_page(&*store.read().unwrap(), "vault", "notes/vault")
            .unwrap()
            .unwrap()
            .id;
        let attendee = page(&store, "people/attendee");
        for summary in ["derived from the vault", "plain"] {
            let input = TimelineInput {
                date: Some("2026-05-03".into()),
                summary: Some(summary.into()),
                ..TimelineInput::default()
            };
            assert!(
                store
                    .add_timeline_entry("people/attendee", &input, &AddTimelineOptions::default())
                    .unwrap()
            );
        }
        let derived =
            crate::owner_only_marks::timeline_rows(&*store.read().unwrap(), Some(attendee))
                .unwrap()
                .into_iter()
                .find(|e| e.summary == "derived from the vault")
                .unwrap()
                .id;
        let args: crate::generations::DerivationInputsArgs = serde_json::from_value(json!({
            "derived": { "table": "timeline_entries", "id": derived.to_string() }, "sourceId": "default",
            "inputs": [{ "table": "pages", "id": vault.to_string() }],
        }))
        .unwrap();
        store.record_derivation_inputs(&args).unwrap();
        let read = |form: Option<OwnerOnlyForm>| -> Vec<String> {
            let options = TimelineOptions {
                exclude_private: form.map(|owner_only| PrivacyPolicy {
                    owner_only,
                    ..PrivacyPolicy::default()
                }),
                ..TimelineOptions::default()
            };
            let mut out: Vec<String> = store
                .get_timeline("people/attendee", &options)
                .unwrap()
                .iter()
                .map(|r| r["summary"].as_str().unwrap().to_string())
                .collect();
            out.sort();
            out
        };
        let both = vec!["derived from the vault".to_string(), "plain".to_string()];
        assert_eq!(read(None), both);
        assert_eq!(read(Some(OwnerOnlyForm::Off)), both);
        assert_eq!(read(Some(OwnerOnlyForm::Fn)), vec!["plain".to_string()]);
        assert_eq!(read(Some(OwnerOnlyForm::Closed)), Vec::<String>::new());
    }
}
