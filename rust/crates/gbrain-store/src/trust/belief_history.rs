//! The belief ledger's reads: the history page (`readBeliefHistoryRows`) and the visible page
//! lifetimes (`listVisibleBeliefLifetimes`) of src/core/engine-sql/trust-tier-reads.ts, and the
//! source probes `readLedgerSource` and `listCoveredSources` of engine-sql/belief.ts.
//!
//! They read the keys of belief_events.rs and belief_lifetimes.rs. The history read walks the
//! `0x00` keys of the source's current incarnation by id between the cursors, in batches, and
//! stops at the limit. Each row's visibility facts come from the indexes:
//! - `stream_visible`: the open lifetime and its live page (same source and slug, the page id when
//!   the lifetime has one) under the remote read floor ([`PrivacyPolicy`]), and for a fact or take
//!   the page not quarantined; null when there is no such page.
//! - `later_private`: the claim index, a later private event of the same claim and subject kind (the newest private
//!   event of a claim is found once, so a long claim costs a few entries per event).
//! - `take_holder`: the event's `value->>'holder'`, else the newest earlier take event of the same
//!   subject that names one (the subject index).
//! - the grant: with `granted_sources`, a link's lifetime must belong to a page of a granted source and a slug ref must lie in
//!   the incarnation of a granted source.
//! - the pages an event names: a link names its endpoints and origin; a fact names its entity (in its value, and in its label
//!   with the pages a bare name key reads as) and, with no page lifetime, its own stream page. Each such page, named by lifetime
//!   or by slug, must pass the floor; a page that does not exist hides nothing.
//!   Every other page an event names, in its key, value or cause (the key and lifetime of the fact a fact moved from or was
//!   replaced by, an ontology fact's entity), is held to the same: a lifetime that is a page lifetime must be open with a
//!   page that passes the floor in a granted source, and a slug ref must name no page that fails the floor.
//! - the `derived.hidden` test: the subject index under every incarnation of the source.
//!
//! Text order is byte order, as PGLite's `C` collation gives it.

use super::belief_events::{CLAIMS, EVENT, EVENTS, EventRecord, SUBJECT, event_key_of, part_key};
use super::belief_lifetimes::{LifetimeRecord, canonical_uuid, record_key};
use crate::cli_reads::entities::arrow_text;
use crate::env::{iso, parse_iso};
use crate::error::{Result, StoreError};
use crate::facts::privacy::NAME_KEY_PAGE_DIRS;
use crate::facts::purge_ledger::has_fact_purges;
use crate::facts::take_purges::has_take_purges;
use crate::facts::{OwnerOnlySources, PrivacyPolicy, has_page_purges, page_hidden_with};
use crate::kv::{KvRead, prefix_end, scan_prefix};
use crate::links::no_nul;
use crate::pages::{PageRecord, read_page};
use crate::sources::{all_sources, read_source};
use crate::{Store, get_json, keys};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

/// The frontmatter key that hides a fact or take stream (`quarantineFilterFragment`).
const QUARANTINE_KEY: &str = "quarantine";
/// The event type that hides the earlier events of its subject.
const HIDDEN: &str = "derived.hidden";
/// `COVERAGE_KEY` (src/core/belief/keys.ts).
pub(super) const COVERAGE_KEY: &str = "[\"coverage\"]";
/// How many candidate events the history read takes per scan.
const BATCH: usize = 256;
/// Entries of a claim's index read at a time while looking for its newest private event.
const CHUNK: usize = 64;

/// `readBeliefHistoryRows`' query (`BeliefHistoryRowQuery`) and the floor the member read.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HistoryQuery {
    pub source_id: String,
    pub slug: Option<String>,
    pub subject_key: Option<String>,
    pub after_id: i64,
    pub limit: i64,
    pub recorded_after: Option<String>,
    pub recorded_until: Option<String>,
    pub subject_keys: Option<Vec<String>>,
    pub before_id: Option<i64>,
    pub descending: bool,
    /// A remote caller's read: the page holds only the events it may read (`remoteVisibleBeliefRows`, the rule
    /// in src/core/belief/history.ts), judged before the limit and the cursor are applied. Absent: every event.
    #[serde(default)]
    pub remote: bool,
    /// The take holders a remote caller may read (`world` when absent).
    #[serde(default)]
    pub takes_holders: Option<Vec<String>>,
    /// The sources a remote caller is granted. With `remote`, a link event is read only when every page its key names (each
    /// endpoint and the origin, by lifetime or by slug) lies in one of them. Absent: no source limit.
    #[serde(default)]
    pub granted_sources: Option<Vec<String>>,
    /// The remote read floor over `p` (`remoteReadFloorSql`).
    pub floor: PrivacyPolicy,
}

/// `listVisibleBeliefLifetimes`' arguments.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct VisibleLifetimesQuery {
    pub lifetimes: Vec<String>,
    /// The remote read floor over `p` (`remoteReadFloorSql`).
    pub floor: PrivacyPolicy,
}

/// `readLedgerSource`'s answer without the batch fields, which the member adds.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSource {
    pub incarnation: String,
    pub purge_epoch: i64,
    pub coverage: Option<String>,
    pub purges_possible: bool,
}

fn corrupt(op: &str) -> StoreError {
    StoreError::invalid(format!("{op}: a belief event index names no event"))
}

fn timestamptz(text: &Option<String>) -> Result<Option<i64>> {
    text.as_deref()
        .map(|t| {
            parse_iso(t).ok_or_else(|| {
                StoreError::invalid(format!(
                    "invalid input syntax for type timestamp with time zone: \"{t}\""
                ))
            })
        })
        .transpose()
}

/// `prefix` and the id range `[from, to)` after it.
pub(super) fn id_range(prefix: &[u8], from: u64, to: Option<u64>) -> (Vec<u8>, Vec<u8>) {
    let at = |id: u64| [prefix, &id.to_be_bytes()[..]].concat();
    let end = match to {
        Some(to) => at(to),
        None => prefix_end(prefix).unwrap_or_else(|| at(u64::MAX)),
    };
    (at(from), end)
}

/// The id at the end of an index key.
fn key_id(key: &[u8]) -> Option<u64> {
    let tail: [u8; 8] = key.get(key.len().checked_sub(8)?..)?.try_into().ok()?;
    Some(u64::from_be_bytes(tail))
}

/// The `(incarnation, id)` of every entry of an index range, read before any event is loaded.
pub(super) fn index_entries(
    read: &dyn KvRead,
    (start, end): (Vec<u8>, Vec<u8>),
    reverse: bool,
) -> Result<Vec<(String, u64)>> {
    let mut out = Vec::new();
    read.scan(&start, &end, reverse, &mut |k, v| {
        if let Some(id) = key_id(k) {
            out.push((String::from_utf8_lossy(v).into_owned(), id));
        }
        true
    })?;
    Ok(out)
}

/// The newest `limit` entries of an index range, as `index_entries` reads them, newest first.
fn index_chunk(
    read: &dyn KvRead,
    (start, end): (Vec<u8>, Vec<u8>),
    limit: usize,
) -> Result<Vec<(String, u64)>> {
    let mut out = Vec::new();
    read.scan(&start, &end, true, &mut |k, v| {
        if let Some(id) = key_id(k) {
            out.push((String::from_utf8_lossy(v).into_owned(), id));
        }
        out.len() < limit
    })?;
    Ok(out)
}

pub(super) fn load_event(
    read: &dyn KvRead,
    op: &str,
    source: &str,
    inc: &str,
    id: u64,
) -> Result<EventRecord> {
    get_json::<EventRecord>(read, &event_key_of(source, inc, id))?.ok_or_else(|| corrupt(op))
}

pub(super) fn subject_prefix(source: &str, kind: &str, key: &str) -> Vec<u8> {
    part_key(&[keys::TRUST, EVENTS, SUBJECT], &[source, kind, key], None)
}

/// `value->>'holder'`.
fn holder(value: &Option<Value>) -> Option<String> {
    value
        .as_ref()?
        .as_object()?
        .get("holder")
        .and_then(arrow_text)
}

/// The live page of an open lifetime: same source and slug, not soft-deleted, and the lifetime's
/// page id when it has one.
fn live_page(read: &dyn KvRead, lifetime: &str) -> Result<Option<PageRecord>> {
    let Some(l) = get_json::<LifetimeRecord>(read, &record_key(lifetime))? else {
        return Ok(None);
    };
    if l.ended_at_us.is_some() {
        return Ok(None);
    }
    let page = read_page(read, &l.source_id, &l.slug)?.filter(|p| {
        p.deleted_at_us.is_none() && l.page_id.is_none_or(|id| u64::try_from(id) == Ok(p.id))
    });
    Ok(page)
}

/// Per-call caches for the history read's row facts.
struct RowFacts<'a> {
    read: &'a dyn KvRead,
    floor: &'a PrivacyPolicy,
    owner_only: OwnerOnlySources,
    /// The open lifetime's page judged: `None` with no live page, else `(passes floor, quarantined)`.
    streams: HashMap<String, Option<(bool, bool)>>,
    /// The `derived.hidden` event ids of each `(subject_kind, subject_key)`, every incarnation.
    hidden: HashMap<(String, String), Vec<u64>>,
    /// Whether each lifetime a link key names is open with a live page that passes the floor (and lies in a granted source).
    lifetimes: HashMap<String, bool>,
    /// The newest private event id of each claim `(claim fingerprint, incarnation, subject kind)`, `None` with none:
    /// a later private event exists exactly when it is above the event's own id. Found once per claim.
    private_claims: HashMap<(String, String, String), Option<u64>>,
    /// The take events of each `(subject key, incarnation)` that name a holder, as `(id, holder)` in id order.
    holders: HashMap<(String, String), Vec<(u64, String)>>,
    /// The granted sources, when the read has a grant.
    granted: Option<BTreeSet<String>>,
    /// The incarnations of the granted sources, read when a link key names a page by slug.
    granted_incarnations: Option<BTreeSet<String>>,
    /// Whether a page of a source, named by slug, exists and fails the floor, by `(source, slug)`.
    slugs: HashMap<(String, String), bool>,
    /// Whether a page named by `<incarnation>:<slug>` (in any source of that incarnation) exists and fails the floor.
    slug_refs: HashMap<String, bool>,
    /// The ids of every source by the lower-cased incarnation it holds, read once for the whole read, the first time a slug ref
    /// is judged: a new slug under a known incarnation then costs no pass over the source catalog.
    sources_by_incarnation: Option<HashMap<String, Vec<String>>>,
}

/// The per-row visibility facts the remote filter reads.
struct Facts {
    stream_visible: Option<bool>,
    later_private: bool,
    take_holder: Option<String>,
}

/// `linkLifetimes` (src/core/belief/history.ts): the pages a link key names, as the `L:<uuid>` (lifetime) and
/// `S:<incarnation>:<slug>` (slug) components of its array (or of the array that follows a leading `lt`). A key that
/// is not such an array names none that can be checked, so the caller reads no event of it.
fn link_refs(subject_key: &str) -> Option<Vec<String>> {
    let parts: Value = serde_json::from_str(subject_key).ok()?;
    let parts = parts.as_array()?;
    let flat = if parts.first().and_then(Value::as_str) == Some("lt") {
        parts.get(1)?.as_array()?
    } else {
        parts
    };
    Some(
        flat.iter()
            .filter_map(Value::as_str)
            .filter(|p| p.starts_with("L:") || p.starts_with("S:"))
            .map(str::to_owned)
            .collect(),
    )
}

/// Every uuid (`8-4-4-4-12` hex digits) in `text`, lower case, in order and without overlap.
fn uuids_in(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 36 <= b.len() {
        let w = &b[i..i + 36];
        let ok = w.iter().enumerate().all(|(k, c)| {
            if matches!(k, 8 | 13 | 18 | 23) {
                *c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        });
        if ok {
            out.push(text[i..i + 36].to_ascii_lowercase());
            i += 36;
        } else {
            i += 1;
        }
    }
    out
}

/// `text` with one level of JSON string escaping undone (an escaped quote and an escaped backslash each become the one character),
/// the form a key has once the JSON string that holds it is read: a key stored inside a value or a cause is escaped once for each
/// string it sits in.
fn unescape_once(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() && matches!(b[i + 1], b'"' | b'\\') {
            out.push(b[i + 1]);
            i += 2;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_default()
}

/// Every `S:<incarnation>:<slug>` in `text` as `(incarnation, slug)`: the incarnation is 36 hex digits and hyphens. A slug may
/// hold a quote, and the end of the slug is not marked in the text (a quote ends a JSON string, and an escape of one in the text
/// is part of the slug), so each place where a slug could end (before a quote or a backslash, and at the end of the text) gives a
/// candidate slug, and the text is read as it is stored and with each of the first two levels of string escaping undone. A
/// candidate that names no page hides nothing, so the extra ones only make the check stricter.
fn slug_refs_in(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut level = text.to_owned();
    for depth in 0..3 {
        if depth > 0 {
            level = unescape_once(&level);
        }
        let b = level.as_bytes();
        let mut i = 0;
        while i + 39 <= b.len() {
            let inc = &b[i + 2..i + 38];
            if b[i] == b'S'
                && b[i + 1] == b':'
                && b[i + 38] == b':'
                && inc.iter().all(|c| c.is_ascii_hexdigit() || *c == b'-')
            {
                let start = i + 39;
                let mut ends: Vec<usize> = b[start..]
                    .iter()
                    .enumerate()
                    .filter(|(_, c)| matches!(c, b'"' | b'\\'))
                    .map(|(n, _)| start + n)
                    .collect();
                ends.push(b.len());
                for end in ends {
                    if end > start && level.is_char_boundary(start) && level.is_char_boundary(end) {
                        let pair = (
                            level[i + 2..i + 38].to_ascii_lowercase(),
                            level[start..end].to_owned(),
                        );
                        if seen.insert(pair.clone()) {
                            out.push(pair);
                        }
                    }
                }
            }
            i += 1;
        }
    }
    out
}

const OP: &str = "readBeliefHistoryRows";

impl RowFacts<'_> {
    fn stream_visible(&mut self, e: &EventRecord) -> Result<Option<bool>> {
        let Some(lifetime) = &e.page_lifetime else {
            return Ok(None);
        };
        if !self.streams.contains_key(lifetime) {
            let judged = match live_page(self.read, lifetime)? {
                Some(page) => Some((
                    !page_hidden_with(self.read, &page, self.floor, &self.owner_only)?,
                    page.frontmatter.contains_key(QUARANTINE_KEY),
                )),
                None => None,
            };
            self.streams.insert(lifetime.clone(), judged);
        }
        Ok(self.streams[lifetime].map(|(floor, quarantined)| {
            floor && (!matches!(e.subject_kind.as_str(), "fact" | "take") || !quarantined)
        }))
    }

    fn hidden_by_later(&mut self, e: &EventRecord) -> Result<bool> {
        let subject = (e.subject_kind.clone(), e.subject_key.clone());
        if !self.hidden.contains_key(&subject) {
            let prefix = subject_prefix(&e.source_id, &e.subject_kind, &e.subject_key);
            let mut ids = Vec::new();
            for (inc, id) in index_entries(self.read, id_range(&prefix, 0, None), false)? {
                if load_event(self.read, OP, &e.source_id, &inc, id)?.event_type == HIDDEN {
                    ids.push(id);
                }
            }
            self.hidden.insert(subject.clone(), ids);
        }
        Ok(self.hidden[&subject]
            .iter()
            .any(|&h| h != e.id && (h > e.id || e.origin == "backfill")))
    }

    /// Whether a later event of the same claim and subject kind is private. The newest private event of the claim
    /// is looked for once, newest first, and stops at the first one, so each event of a long claim asks a map and
    /// not the rest of the claim's index.
    fn later_private(&mut self, e: &EventRecord) -> Result<bool> {
        let Some(fp) = &e.claim_fp else {
            return Ok(false);
        };
        let claim = (
            fp.clone(),
            e.source_incarnation.clone(),
            e.subject_kind.clone(),
        );
        if !self.private_claims.contains_key(&claim) {
            let newest = self.newest_private(e, fp)?;
            self.private_claims.insert(claim.clone(), newest);
        }
        Ok(self.private_claims[&claim].is_some_and(|newest| newest > e.id))
    }

    /// The newest private event of `e`'s claim, incarnation and subject kind, read newest first in chunks and
    /// stopped at the first.
    fn newest_private(&self, e: &EventRecord, fp: &str) -> Result<Option<u64>> {
        let prefix = part_key(&[keys::TRUST, CLAIMS], &[&e.source_id, fp], None);
        let mut below = None;
        loop {
            let chunk = index_chunk(self.read, id_range(&prefix, 0, below), CHUNK)?;
            let Some(&(_, oldest)) = chunk.last() else {
                return Ok(None);
            };
            for (inc, id) in &chunk {
                if *inc != e.source_incarnation {
                    continue;
                }
                let v = load_event(self.read, OP, &e.source_id, inc, *id)?;
                if v.subject_kind == e.subject_kind && v.visibility == "private" {
                    return Ok(Some(*id));
                }
            }
            if chunk.len() < CHUNK {
                return Ok(None);
            }
            below = Some(oldest);
        }
    }

    /// The take holder: the event's own, else the newest earlier take event of its key that names one, in its
    /// incarnation. The events of a key that name a holder are read once.
    fn take_holder(&mut self, e: &EventRecord) -> Result<Option<String>> {
        if e.subject_kind != "take" {
            return Ok(None);
        }
        if let Some(h) = holder(&e.value) {
            return Ok(Some(h));
        }
        let key = (e.subject_key.clone(), e.source_incarnation.clone());
        if !self.holders.contains_key(&key) {
            let prefix = subject_prefix(&e.source_id, "take", &e.subject_key);
            let mut named = Vec::new();
            for (inc, id) in index_entries(self.read, id_range(&prefix, 0, None), false)? {
                if inc == e.source_incarnation {
                    if let Some(h) =
                        holder(&load_event(self.read, OP, &e.source_id, &inc, id)?.value)
                    {
                        named.push((id, h));
                    }
                }
            }
            self.holders.insert(key.clone(), named);
        }
        let named = &self.holders[&key];
        let before = named.partition_point(|(id, _)| *id < e.id);
        Ok(before.checked_sub(1).map(|i| named[i].1.clone()))
    }

    fn facts(&mut self, e: &EventRecord) -> Result<Facts> {
        Ok(Facts {
            stream_visible: self.stream_visible(e)?,
            later_private: self.later_private(e)?,
            take_holder: self.take_holder(e)?,
        })
    }

    /// Whether the lifetime is open with a live page that passes the floor (`listVisibleBeliefLifetimes`).
    fn lifetime_visible(&mut self, lifetime: &str) -> Result<bool> {
        let Ok(lifetime) = canonical_uuid(lifetime) else {
            return Ok(false);
        };
        if let Some(seen) = self.lifetimes.get(&lifetime) {
            return Ok(*seen);
        }
        let seen = match live_page(self.read, &lifetime)? {
            Some(page) => {
                self.granted
                    .as_ref()
                    .is_none_or(|g| g.contains(&page.source_id))
                    && !page_hidden_with(self.read, &page, self.floor, &self.owner_only)?
            }
            None => false,
        };
        self.lifetimes.insert(lifetime, seen);
        Ok(seen)
    }

    /// Whether a page a link key names by slug (`S:<incarnation>:<slug>`) lies in a granted source: the incarnation is
    /// the incarnation of one of them. With no grant, any is.
    fn slug_in_grant(&mut self, reference: &str) -> Result<bool> {
        let Some(granted) = &self.granted else {
            return Ok(true);
        };
        if self.granted_incarnations.is_none() {
            let mut found = BTreeSet::new();
            for source in granted {
                if let Some(s) = read_source(self.read, source)? {
                    found.insert(s.incarnation.to_ascii_lowercase());
                }
            }
            self.granted_incarnations = Some(found);
        }
        let incarnation = reference.split(':').next().unwrap_or_default();
        Ok(self
            .granted_incarnations
            .as_ref()
            .is_some_and(|found| found.contains(&incarnation.to_ascii_lowercase())))
    }

    /// `remoteVisibleBeliefRows` (src/core/belief/history.ts): whether a remote caller reading the take holders
    /// `holders` may read the event.
    fn readable(&mut self, e: &EventRecord, f: &Facts, holders: &[String]) -> Result<bool> {
        if e.visibility != "world" || f.later_private {
            return Ok(false);
        }
        if e.subject_kind == "take" && !f.take_holder.as_ref().is_some_and(|h| holders.contains(h))
        {
            return Ok(false);
        }
        let stream = if e.page_lifetime.is_none() {
            e.subject_kind == "fact"
        } else {
            f.stream_visible == Some(true)
        };
        if !stream {
            return Ok(false);
        }
        let mut refs = Vec::new();
        if matches!(e.subject_kind.as_str(), "link" | "link_transition") {
            let Some(named) = link_refs(&e.subject_key) else {
                return Ok(false);
            };
            refs = named;
        } else if e.subject_kind == "fact" {
            // A fact names its entity in its value and in its label, and a fact with no page lifetime sits on its stream's page
            // itself: each page must be one the caller may read, as the page a fact is read on is (`privateEntityFilterForCaller`).
            if let Some(entity) = e
                .value
                .as_ref()
                .and_then(|v| v.get("entity"))
                .and_then(Value::as_str)
            {
                refs.push(entity.to_owned());
            }
            if self.fact_pages_hidden(e)? {
                return Ok(false);
            }
        }
        for reference in refs {
            let named = match (reference.strip_prefix("L:"), reference.strip_prefix("S:")) {
                (Some(lifetime), _) => self.lifetime_visible(lifetime)?,
                (None, Some(slug)) => self.slug_in_grant(slug)?,
                (None, None) => true,
            };
            if !named {
                return Ok(false);
            }
        }
        Ok(!self.names_hidden_page(e)?)
    }

    /// Whether a lifetime or a slug ref anywhere in the event's key, value or cause names a page the caller may not read: a
    /// lifetime that is a page lifetime must be open with a live page that passes the floor (and lies in a granted source), and
    /// a slug ref must lie in a granted incarnation and name no page that fails the floor. A uuid that is no page lifetime names
    /// nothing, and neither does a slug ref of a page that does not exist.
    fn names_hidden_page(&mut self, e: &EventRecord) -> Result<bool> {
        let text = format!(
            "{} {} {}",
            e.subject_key,
            e.value.as_ref().map(Value::to_string).unwrap_or_default(),
            e.cause
        );
        for lifetime in uuids_in(&text) {
            if get_json::<LifetimeRecord>(self.read, &record_key(&lifetime))?.is_some()
                && !self.lifetime_visible(&lifetime)?
            {
                return Ok(true);
            }
        }
        for (incarnation, slug) in slug_refs_in(&text) {
            let reference = format!("{incarnation}:{slug}");
            if !self.slug_in_grant(&reference)? || self.slug_ref_hidden(&reference)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether a page named by `<incarnation>:<slug>` exists, in a source of that incarnation, and fails the floor: the
    /// page a link or a fact names by slug when the page has no lifetime. A page that does not exist hides nothing.
    fn slug_ref_hidden(&mut self, reference: &str) -> Result<bool> {
        if let Some(seen) = self.slug_refs.get(reference) {
            return Ok(*seen);
        }
        let (incarnation, slug) = reference.split_once(':').unwrap_or((reference, ""));
        if self.sources_by_incarnation.is_none() {
            let mut by: HashMap<String, Vec<String>> = HashMap::new();
            for source in all_sources(self.read)? {
                by.entry(source.incarnation.to_ascii_lowercase())
                    .or_default()
                    .push(source.id);
            }
            self.sources_by_incarnation = Some(by);
        }
        let sources = self
            .sources_by_incarnation
            .as_ref()
            .and_then(|by| by.get(&incarnation.to_ascii_lowercase()))
            .cloned()
            .unwrap_or_default();
        let mut hidden = false;
        for source in sources {
            if self.slug_hidden(&source, slug)? {
                hidden = true;
                break;
            }
        }
        self.slug_refs.insert(reference.to_owned(), hidden);
        Ok(hidden)
    }

    /// Whether a page of the source exists at the slug (live or in the trash) and fails the floor.
    fn slug_hidden(&mut self, source: &str, slug: &str) -> Result<bool> {
        let key = (source.to_owned(), slug.to_owned());
        if let Some(seen) = self.slugs.get(&key) {
            return Ok(*seen);
        }
        let hidden = match read_page(self.read, source, slug)? {
            Some(page) => page_hidden_with(self.read, &page, self.floor, &self.owner_only)?,
            None => false,
        };
        self.slugs.insert(key, hidden);
        Ok(hidden)
    }

    /// Whether a page a fact event names outside its value fails the floor: the page its label names as the entity (and the
    /// pages a bare name key reads as), and, with no page lifetime, the page of its stream.
    fn fact_pages_hidden(&mut self, e: &EventRecord) -> Result<bool> {
        if e.page_lifetime.is_none() && self.slug_hidden(&e.source_id, &e.slug)? {
            return Ok(true);
        }
        let Some(entity) = e
            .cause
            .get("label")
            .and_then(|l| l.get("entity_slug"))
            .and_then(Value::as_str)
        else {
            return Ok(false);
        };
        if self.slug_hidden(&e.source_id, entity)? {
            return Ok(true);
        }
        if !entity.contains('/') {
            for dir in NAME_KEY_PAGE_DIRS {
                if self.slug_hidden(&e.source_id, &format!("{dir}/{entity}"))? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    fn row(e: EventRecord, f: Facts) -> Value {
        let Facts {
            stream_visible,
            later_private,
            take_holder,
        } = f;
        json!({
            "id": e.id,
            "slug": e.slug,
            "page_lifetime": e.page_lifetime,
            "subject_kind": e.subject_kind,
            "subject_key": e.subject_key,
            "event_type": e.event_type,
            "origin": e.origin,
            "trust_tier": e.trust_tier,
            "writer_tier": e.writer_tier,
            "tier_basis": e.tier_basis,
            "visibility": e.visibility,
            "recorded_at": iso(e.recorded_at_us),
            "source_time": e.source_time_us.map(iso),
            "value": e.value,
            "value_hash": e.value_hash,
            "prior_hash": e.prior_hash,
            "state_hash": e.state_hash,
            "cause": e.cause,
            "purged": e.purged,
            "redacted_fields": e.redacted_fields,
            "stream_visible": stream_visible,
            "later_private": later_private,
            "take_holder": take_holder,
        })
    }
}

/// The history read's filters that need no other key.
fn admits(q: &HistoryQuery, after: Option<i64>, until: Option<i64>, e: &EventRecord) -> bool {
    q.slug.as_ref().is_none_or(|s| *s == e.slug)
        && q.subject_key.as_ref().is_none_or(|k| *k == e.subject_key)
        && after.is_none_or(|t| e.recorded_at_us > t)
        && until.is_none_or(|t| e.recorded_at_us <= t)
        && q.subject_keys
            .as_ref()
            .is_none_or(|ks| ks.contains(&e.subject_key))
}

impl Store {
    /// `readBeliefHistoryRows`: one page of the source's current-incarnation events by id (after
    /// `afterId`, before `beforeId`, under the slug, subject and recorded-time filters), less the
    /// events a `derived.hidden` event of their subject hides, each with its visibility facts
    /// (module doc). Nothing for an unknown source.
    pub fn read_belief_history_rows(&self, q: &HistoryQuery) -> Result<Vec<Value>> {
        no_nul(OP, &[("sourceId", &q.source_id)])?;
        for (name, text) in [("slug", &q.slug), ("subjectKey", &q.subject_key)] {
            if let Some(t) = text {
                no_nul(OP, &[(name, t)])?;
            }
        }
        for k in q.subject_keys.iter().flatten() {
            no_nul(OP, &[("subjectKeys", k)])?;
        }
        if q.limit < 0 {
            return Err(StoreError::invalid("LIMIT must not be negative"));
        }
        let after = timestamptz(&q.recorded_after)?;
        let until = timestamptz(&q.recorded_until)?;
        let read = self.read()?;
        let Some(source) = read_source(&*read, &q.source_id)? else {
            return Ok(Vec::new());
        };
        let limit = usize::try_from(q.limit).unwrap_or(usize::MAX);
        let prefix = part_key(
            &[keys::TRUST, EVENTS, EVENT],
            &[&q.source_id, &source.incarnation],
            None,
        );
        let mut low = u64::try_from(q.after_id.max(0))
            .unwrap_or(0)
            .saturating_add(1);
        let mut high = match q.before_id {
            Some(b) if b <= 1 => return Ok(Vec::new()),
            Some(b) => Some(u64::try_from(b).unwrap_or(u64::MAX)),
            None => None,
        };
        let mut facts = RowFacts {
            read: &*read,
            floor: &q.floor,
            owner_only: OwnerOnlySources::read(&*read)?,
            streams: HashMap::new(),
            hidden: HashMap::new(),
            lifetimes: HashMap::new(),
            private_claims: HashMap::new(),
            holders: HashMap::new(),
            granted: q
                .granted_sources
                .as_ref()
                .map(|g| g.iter().cloned().collect()),
            granted_incarnations: None,
            slugs: HashMap::new(),
            slug_refs: HashMap::new(),
            sources_by_incarnation: None,
        };
        // A remote read judges each event before the limit and the cursor count it, so a hidden event takes no
        // place in a page and a cursor is only ever the id of an event the caller may read.
        let holders = q.remote.then(|| {
            q.takes_holders
                .clone()
                .unwrap_or_else(|| vec!["world".to_owned()])
        });
        let mut out = Vec::new();
        while out.len() < limit && high.is_none_or(|h| low < h) {
            let (start, end) = id_range(&prefix, low, high);
            let mut batch: Vec<EventRecord> = Vec::new();
            let mut failure = None;
            let mut scanned = 0usize;
            let mut last = None;
            read.scan(&start, &end, q.descending, &mut |_, v| {
                scanned += 1;
                match serde_json::from_slice::<EventRecord>(v) {
                    Ok(e) => {
                        last = Some(e.id);
                        if admits(q, after, until, &e) {
                            batch.push(e);
                        }
                    }
                    Err(e) => failure = Some(StoreError::from(e)),
                }
                failure.is_none() && scanned < BATCH
            })?;
            if let Some(e) = failure {
                return Err(e);
            }
            for e in batch {
                if out.len() == limit {
                    break;
                }
                if facts.hidden_by_later(&e)? {
                    continue;
                }
                // A private event is never sent to a remote caller: no fact of it needs reading.
                if holders.is_some() && e.visibility != "world" {
                    continue;
                }
                let f = facts.facts(&e)?;
                if let Some(holders) = &holders
                    && !facts.readable(&e, &f, holders)?
                {
                    continue;
                }
                out.push(RowFacts::row(e, f));
            }
            match last {
                Some(id) if scanned == BATCH => {
                    if q.descending {
                        high = Some(id);
                    } else {
                        low = id.saturating_add(1);
                    }
                }
                _ => break,
            }
        }
        Ok(out)
    }

    /// `listVisibleBeliefLifetimes`: the listed lifetimes (each a `uuid`) that are open and whose
    /// live page passes the floor, each once, in text order.
    pub fn list_visible_belief_lifetimes(&self, q: &VisibleLifetimesQuery) -> Result<Vec<String>> {
        let lifetimes = q
            .lifetimes
            .iter()
            .map(|l| canonical_uuid(l))
            .collect::<Result<BTreeSet<_>>>()?;
        let read = self.read()?;
        let owner_only = OwnerOnlySources::read(&*read)?;
        let mut out = Vec::new();
        for lifetime in lifetimes {
            if let Some(page) = live_page(&*read, &lifetime)?
                && !page_hidden_with(&*read, &page, &q.floor, &owner_only)?
            {
                out.push(lifetime);
            }
        }
        Ok(out)
    }

    /// `readLedgerSource`: the source's incarnation and purge epoch, its newest coverage event
    /// other than `coverage.restored` in that incarnation, and whether a purge is possible (a
    /// raised epoch or any fact, take or page purge tombstone). Null for an unknown source.
    pub fn read_ledger_source(&self, source_id: &str) -> Result<Option<LedgerSource>> {
        const OP: &str = "readLedgerSource";
        no_nul(OP, &[("sourceId", source_id)])?;
        let read = self.read()?;
        let Some(source) = read_source(&*read, source_id)? else {
            return Ok(None);
        };
        let prefix = subject_prefix(source_id, "coverage", COVERAGE_KEY);
        let mut coverage = None;
        for (inc, id) in index_entries(&*read, id_range(&prefix, 0, None), true)? {
            if inc != source.incarnation {
                continue;
            }
            let e = load_event(&*read, OP, source_id, &inc, id)?;
            if e.event_type != "coverage.restored" {
                coverage = Some(e.event_type);
                break;
            }
        }
        let purges_possible = source.purge_epoch > 0
            || has_fact_purges(&*read, source_id)?
            || has_take_purges(&*read, source_id)?
            || has_page_purges(&*read, source_id)?;
        Ok(Some(LedgerSource {
            incarnation: source.incarnation,
            purge_epoch: source.purge_epoch,
            coverage,
            purges_possible,
        }))
    }

    /// `listCoveredSources`: the sources with a coverage event about `subject_key` in their
    /// current incarnation, by id.
    pub fn list_covered_sources(&self, subject_key: &str) -> Result<Vec<String>> {
        no_nul("listCoveredSources", &[("subjectKey", subject_key)])?;
        let read = self.read()?;
        let mut out = Vec::new();
        for source in all_sources(&*read)? {
            let prefix = subject_prefix(&source.id, "coverage", subject_key);
            let mut found = false;
            scan_prefix(&*read, &prefix, false, &mut |_, v| {
                found = v == source.incarnation.as_bytes();
                !found
            })?;
            if found {
                out.push(source.id);
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod work_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::store;
    use crate::trust::belief_events::EventInsert;
    use crate::trust::belief_lifetimes::LifetimeMint;

    #[test]
    fn a_slug_ref_with_a_quote_or_a_backslash_is_named_whole() {
        let inc = "7da4f4ad-b08d-4744-8e03-ba552aac0348";
        let named = |text: &str, slug: &str| {
            slug_refs_in(text).contains(&(inc.to_owned(), slug.to_owned()))
        };
        // A key, a value and a cause as they are stored: serialized once, and a key inside a string serialized twice.
        let key = serde_json::to_string(&json!(["l", format!("S:{inc}:notes/a\"b")])).unwrap();
        assert!(named(&key, "notes/a\"b"));
        let value = json!({ "entity": format!("S:{inc}:notes/a\"b") }).to_string();
        assert!(named(&value, "notes/a\"b"));
        let cause = json!({ "from_key": json!(["f", format!("S:{inc}:notes/a\"b")]).to_string() })
            .to_string();
        assert!(named(&cause, "notes/a\"b"));
        assert!(named(
            &json!({ "entity": format!("S:{inc}:notes/a\\b") }).to_string(),
            "notes/a\\b"
        ));
        // The short slug stays a candidate, a slug with no quote is named as before, and an empty slug names nothing.
        assert!(named(&value, "notes/a"));
        assert!(named(
            &json!({ "entity": format!("S:{inc}:notes/plain") }).to_string(),
            "notes/plain"
        ));
        assert!(slug_refs_in(&format!("S:{inc}:")).is_empty());
    }

    #[test]
    fn a_slug_ref_followed_by_many_quotes_is_one_reference() {
        // An ordinary fact text with one ref and a run of quotes. Each reference is one slug, so the work for the text is the
        // length of the text and the number of refs stays one however many quotes follow it.
        let inc = "7da4f4ad-b08d-4744-8e03-ba552aac0348";
        let text = format!("S:{inc}:notes/a {}", "\"".repeat(2000));
        assert!(
            slug_refs_in(&text).len() <= 4,
            "{} candidate slugs for one ref",
            slug_refs_in(&text).len()
        );
    }

    const PUB: &str = "22222222-2222-2222-2222-222222222222";
    const L1: &str = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const L2: &str = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

    fn incarnation(store: &Store) -> String {
        read_source(&*store.read().unwrap(), "default")
            .unwrap()
            .unwrap()
            .incarnation
    }

    fn page(store: &Store, slug: &str, frontmatter: Value) -> i32 {
        let input: crate::pages::PageInput = serde_json::from_value(json!({
            "type": "note", "title": slug, "compiled_truth": "body", "timeline": "",
            "frontmatter": frontmatter,
        }))
        .unwrap();
        let got = store
            .put_page(slug, &input, &crate::pages::PutPageOptions::default())
            .unwrap();
        i32::try_from(got["id"].as_u64().unwrap()).unwrap()
    }

    fn mint(store: &Store, lifetime: &str, slug: &str, page_id: i32) {
        store
            .mint_belief_lifetime(&LifetimeMint {
                lifetime: Some(lifetime.into()),
                source_id: Some("default".into()),
                incarnation: Some(incarnation(store)),
                slug: Some(slug.into()),
                page_id: Some(page_id),
            })
            .unwrap();
    }

    fn event(store: &Store, key: &str, extra: Value) {
        let mut base = json!({
            "event_key": key, "source_id": "default", "source_incarnation": incarnation(store),
            "page_lifetime": null, "slug": "people/a", "subject_kind": "take", "subject_key": "k",
            "event_type": "asserted", "origin": "live", "trust_tier": "owner", "writer_tier": null,
            "tier_basis": "row", "visibility": "world", "publication_id": PUB, "ord": 0,
            "source_time": null, "valid_from": null, "valid_until": null,
            "value": null, "value_hash": null, "prior_hash": null, "state_hash": "s",
            "cause": "{}", "claim_fp": null, "purged": false, "redacted_fields": null,
        });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        let row: EventInsert = serde_json::from_value(base).unwrap();
        assert_eq!(store.insert_belief_events(&[row]).unwrap(), 1);
    }

    fn floor() -> PrivacyPolicy {
        PrivacyPolicy {
            entity_privacy: true,
            ..PrivacyPolicy::default()
        }
    }

    fn query(extra: Value) -> HistoryQuery {
        let mut base = json!({
            "sourceId": "default", "slug": null, "subjectKey": null, "afterId": 0, "limit": 100,
            "recordedAfter": null, "recordedUntil": null, "subjectKeys": null, "beforeId": null,
            "descending": false, "floor": {"honorAliases": false, "entityPrivacy": true},
        });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        serde_json::from_value(base).unwrap()
    }

    fn pick(rows: &[Value], field: &str) -> Vec<Value> {
        rows.iter().map(|r| r[field].clone()).collect()
    }

    #[test]
    fn history_rows_carry_their_visibility_facts_and_skip_hidden_events() {
        let store = store();
        let open = page(&store, "people/a", json!({}));
        let quarantined = page(&store, "people/q", json!({"quarantine": "x"}));
        mint(&store, L1, "people/a", open);
        mint(&store, L2, "people/q", quarantined);
        let holder =
            json!({"value": "{\"holder\": \"alice\"}", "claim_fp": "fp", "page_lifetime": L1});
        event(&store, "e1", holder);
        event(
            &store,
            "e2",
            json!({"claim_fp": "fp", "visibility": "private", "page_lifetime": L1}),
        );
        event(
            &store,
            "e3",
            json!({"subject_kind": "fact", "subject_key": "f", "page_lifetime": L2}),
        );
        event(
            &store,
            "e4",
            json!({"subject_kind": "fact", "subject_key": "f", "event_type": HIDDEN}),
        );
        event(
            &store,
            "e5",
            json!({"subject_kind": "page", "subject_key": "p", "page_lifetime": L2}),
        );
        let rows = store.read_belief_history_rows(&query(json!({}))).unwrap();
        assert_eq!(pick(&rows, "id"), [1, 2, 4, 5].map(Value::from));
        assert_eq!(
            pick(&rows, "later_private"),
            [true, false, false, false].map(Value::from)
        );
        assert_eq!(
            pick(&rows, "take_holder"),
            [json!("alice"), json!("alice"), Value::Null, Value::Null]
        );
        // A quarantined page hides its fact and take streams only.
        assert_eq!(
            pick(&rows, "stream_visible"),
            [json!(true), json!(true), Value::Null, json!(true)]
        );
        assert_eq!(rows[0]["value"], json!({"holder": "alice"}));
        let desc = store
            .read_belief_history_rows(&query(
                json!({"descending": true, "limit": 2, "beforeId": 5}),
            ))
            .unwrap();
        assert_eq!(pick(&desc, "id"), [4, 2].map(Value::from));
        let after = store
            .read_belief_history_rows(&query(json!({"afterId": 1, "subjectKeys": ["k"]})))
            .unwrap();
        assert_eq!(pick(&after, "id"), [Value::from(2)]);
        let none = store.read_belief_history_rows(&query(json!({"sourceId": "nope"})));
        assert!(none.unwrap().is_empty());
        let bad = store.read_belief_history_rows(&query(json!({"recordedAfter": "x"})));
        assert!(
            bad.unwrap_err()
                .message
                .contains("timestamp with time zone")
        );
    }

    #[test]
    fn a_remote_read_judges_each_event_before_the_limit_and_the_cursor() {
        let store = store();
        let open = page(&store, "people/a", json!({}));
        let private = page(&store, "people/p", json!({"visibility": "private"}));
        mint(&store, L1, "people/a", open);
        mint(&store, L2, "people/p", private);
        let fact = |key: &str, lifetime: Value| json!({"subject_kind": "fact", "subject_key": key, "page_lifetime": lifetime});
        // Ids 1..=6 are events the caller may not read: a private page's stream, a private event, a take of another
        // holder, a link that names the private page's lifetime and one with a key that is no list.
        event(&store, "a1", fact("hidden", json!(L2)));
        event(
            &store,
            "a2",
            json!({"subject_kind": "fact", "subject_key": "hidden", "visibility": "private"}),
        );
        event(
            &store,
            "a3",
            json!({"subject_kind": "take", "subject_key": "t", "value": "{\"holder\": \"eve\"}", "page_lifetime": L1}),
        );
        let link =
            |key: &str| json!({"subject_kind": "link", "subject_key": key, "page_lifetime": L1});
        event(
            &store,
            "a4",
            link(&format!("[\"lt\", [\"L:{L2}\", \"L:{L1}\"]]")),
        );
        event(&store, "a5", link(&format!("[\"L:{L1}\", \"L:{L2}\"]")));
        event(&store, "a6", link("not a list"));
        // Ids 7..=9 are readable: a fact with no page, a link between open pages, a take of the holder `world`.
        event(&store, "b1", fact("seen", Value::Null));
        event(&store, "b2", link(&format!("[\"lt\", [\"L:{L1}\"]]")));
        event(
            &store,
            "b3",
            json!({"subject_kind": "take", "subject_key": "w", "value": "{\"holder\": \"world\"}", "page_lifetime": L1}),
        );
        let remote = |extra: Value| {
            let mut base = json!({"remote": true});
            for (k, v) in extra.as_object().unwrap() {
                base[k] = v.clone();
            }
            query(base)
        };
        let ids = |q: HistoryQuery| pick(&store.read_belief_history_rows(&q).unwrap(), "id");
        assert_eq!(ids(query(json!({}))).len(), 9);
        assert_eq!(ids(remote(json!({}))), [7, 8, 9].map(Value::from));
        // One readable event a page, whatever the number of hidden ones in front of it, and the cursor is that event's id.
        assert_eq!(ids(remote(json!({"limit": 1}))), [Value::from(7)]);
        assert_eq!(
            ids(remote(json!({"limit": 1, "afterId": 7}))),
            [Value::from(8)]
        );
        assert_eq!(
            ids(remote(json!({"limit": 1, "afterId": 9}))),
            Vec::<Value>::new()
        );
        assert_eq!(
            ids(remote(json!({"limit": 2, "descending": true}))),
            [9, 8].map(Value::from)
        );
        assert_eq!(
            ids(remote(
                json!({"limit": 1, "descending": true, "beforeId": 8})
            )),
            [Value::from(7)]
        );
        // A subject, a window and a key list that match only hidden events answer as ones that match nothing.
        let nothing = [
            json!({"subjectKey": "hidden"}),
            json!({"subjectKeys": ["hidden", "no-such-key"]}),
            json!({"recordedAfter": "2999-01-01T00:00:00Z"}),
            json!({"slug": "people/none"}),
        ];
        for extra in nothing {
            let mut q = json!({"limit": 1});
            for (k, v) in extra.as_object().unwrap() {
                q[k] = v.clone();
            }
            assert_eq!(ids(remote(q)), Vec::<Value>::new(), "{extra}");
        }
        // The take holders the caller may read come from the query.
        let eve = remote(json!({"takesHolders": ["eve"]}));
        assert_eq!(ids(eve), [3, 7, 8].map(Value::from));
        // Once the page of a link's lifetime is soft-deleted, the link's events are no longer readable.
        store.soft_delete_page("people/a", Some("default")).unwrap();
        assert_eq!(ids(remote(json!({}))), [7].map(Value::from));
    }

    #[test]
    fn visible_lifetimes_are_open_live_and_pass_the_floor() {
        let store = store();
        let open = page(&store, "people/a", json!({}));
        let private = page(&store, "people/p", json!({"visibility": "private"}));
        mint(&store, L1, "people/a", open);
        mint(&store, L2, "people/p", private);
        let q = |lifetimes: &[&str]| VisibleLifetimesQuery {
            lifetimes: lifetimes.iter().map(|l| l.to_string()).collect(),
            floor: floor(),
        };
        let upper = L1.to_uppercase();
        let got = store
            .list_visible_belief_lifetimes(&q(&[L2, &upper, L1]))
            .unwrap();
        assert_eq!(got, vec![L1.to_string()]);
        assert!(store.list_visible_belief_lifetimes(&q(&["x"])).is_err());
        store.soft_delete_page("people/a", Some("default")).unwrap();
        assert!(
            store
                .list_visible_belief_lifetimes(&q(&[L1]))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn the_ledger_source_reads_coverage_and_the_covered_sources() {
        let store = store();
        let before = store.read_ledger_source("default").unwrap().unwrap();
        assert_eq!((before.coverage, before.purges_possible), (None, false));
        assert_eq!(
            store.list_covered_sources(COVERAGE_KEY).unwrap(),
            Vec::<String>::new()
        );
        let coverage = |key: &str, kind: &str| json!({"subject_kind": "coverage", "subject_key": COVERAGE_KEY, "event_type": kind, "event_key": key});
        event(&store, "c1", coverage("c1", "coverage.started"));
        event(&store, "c2", coverage("c2", "coverage.restored"));
        let got = store.read_ledger_source("default").unwrap().unwrap();
        assert_eq!(got.coverage.as_deref(), Some("coverage.started"));
        assert_eq!(got.incarnation, incarnation(&store));
        assert_eq!(
            store.list_covered_sources(COVERAGE_KEY).unwrap(),
            vec!["default"]
        );
        assert!(store.read_ledger_source("nope").unwrap().is_none());
    }
}
