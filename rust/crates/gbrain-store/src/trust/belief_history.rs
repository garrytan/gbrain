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
//! - the pages an event names, read by the grammar its writers use (refs.rs, and "The pages a belief event names" in
//!   docs/designs/rust-engine/multi-user-server.md), never by scanning text: its key, its value (a fact's entity) and the cause
//!   fields that hold keys, lifetimes and slugs are parsed, and each reference gives exactly one lifetime or one slug. A lifetime
//!   must be open with a live page that passes the floor in a granted source; a slug ref must lie in the incarnation of a granted
//!   source and name no page of it that fails the floor; a page that does not exist at a slug hides nothing. A fact's label names
//!   its subject, entity and page slugs (with the pages a bare name key reads as), a link's label names `[source, slug]` pairs, and
//!   a fact with no page lifetime sits on its own stream's page: each must pass the floor, and the slugs of a rename must each name a
//!   page that exists now and passes it. An event whose key, value or cause does not parse by the grammar is hidden. Free text (a
//!   claim, a note, a context) is never read for references.
//! - the rule of the whole read: an event is returned only when it names no subject other than its own. The table (table.rs) hides
//!   an event that carries a field naming another subject (a retier's inputs, a replaced or replacing key, the key a move came
//!   from, an ontology key), a hash of held or released text, or that is of a kind it marks `!` (a bulk summary, a release, a hold, a
//!   fact's contested event and hidden derived rows), and a fact's own key must say `world`.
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
use std::collections::{BTreeSet, HashMap};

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
    slug_refs: HashMap<(String, String), bool>,
    /// The ids of every source by the lower-cased incarnation it holds, read once for the whole read, the first time a slug ref
    /// is judged: a new slug under a known incarnation then costs no pass over the source catalog.
    sources_by_incarnation: Option<HashMap<String, Vec<String>>>,
    /// Whether a page of a source, named by slug, exists now and passes the floor, by `(source, slug)`.
    live_slugs: HashMap<(String, String), bool>,
}

/// The per-row visibility facts the remote filter reads.
struct Facts {
    stream_visible: Option<bool>,
    later_private: bool,
    take_holder: Option<String>,
}

mod refs;
mod table;
use refs::PageRef;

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
            let newest =
                self.newest_private(&e.source_id, &e.source_incarnation, &e.subject_kind, fp)?;
            self.private_claims.insert(claim.clone(), newest);
        }
        Ok(self.private_claims[&claim].is_some_and(|newest| newest > e.id))
    }

    /// The newest private event of `e`'s claim, incarnation and subject kind, read newest first in chunks and
    /// stopped at the first.
    fn newest_private(
        &self,
        source: &str,
        incarnation: &str,
        kind: &str,
        fp: &str,
    ) -> Result<Option<u64>> {
        let prefix = part_key(&[keys::TRUST, CLAIMS], &[source, fp], None);
        let mut below = None;
        loop {
            let chunk = index_chunk(self.read, id_range(&prefix, 0, below), CHUNK)?;
            let Some(&(_, oldest)) = chunk.last() else {
                return Ok(None);
            };
            for (inc, id) in &chunk {
                if inc != incarnation {
                    continue;
                }
                let v = load_event(self.read, OP, source, inc, *id)?;
                if v.subject_kind == kind && v.visibility == "private" {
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
        let named = self.holders_of(&e.source_id, &e.source_incarnation, &e.subject_key)?;
        let before = named.partition_point(|(id, _)| *id < e.id);
        Ok(before.checked_sub(1).map(|i| named[i].1.clone()))
    }

    /// The take events of a key in an incarnation that name a holder, as `(id, holder)` in id order, read once.
    fn holders_of(
        &mut self,
        source: &str,
        incarnation: &str,
        key: &str,
    ) -> Result<&Vec<(u64, String)>> {
        let at = (key.to_owned(), incarnation.to_owned());
        if !self.holders.contains_key(&at) {
            let prefix = subject_prefix(source, "take", key);
            let mut named = Vec::new();
            for (inc, id) in index_entries(self.read, id_range(&prefix, 0, None), false)? {
                if inc == incarnation {
                    if let Some(h) = holder(&load_event(self.read, OP, source, &inc, id)?.value) {
                        named.push((id, h));
                    }
                }
            }
            self.holders.insert(at.clone(), named);
        }
        Ok(&self.holders[&at])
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

    /// Whether a page named by slug lies in a granted source: the incarnation (lower case) is the incarnation of one of them.
    /// With no grant, any is.
    fn incarnation_granted(&mut self, incarnation: &str) -> Result<bool> {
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
        Ok(self
            .granted_incarnations
            .as_ref()
            .is_some_and(|found| found.contains(incarnation)))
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
        // The pages the event names, by the grammar of its writers and the table of its kind (refs.rs, table.rs): an event of a kind the
        // table does not list, or that does not parse by it, is not read.
        let Some(named) = refs::named_pages(
            &e.subject_kind,
            &e.event_type,
            &e.subject_key,
            e.value.as_ref(),
            &e.cause,
        ) else {
            return Ok(false);
        };
        if self.label_pages_hidden(e, &named)? {
            return Ok(false);
        }
        for reference in &named.refs {
            let hidden = match reference {
                PageRef::Lifetime(lifetime) => !self.lifetime_visible(lifetime)?,
                PageRef::Slug { incarnation, slug } => {
                    !self.incarnation_granted(incarnation)?
                        || self.slug_ref_hidden(incarnation, slug)?
                }
            };
            if hidden {
                return Ok(false);
            }
        }
        for slug in &named.live_slugs {
            if !self.slug_live(&e.source_id, slug)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// The ids of the sources that hold an incarnation (lower case), read once for the whole read.
    fn sources_of(&mut self, incarnation: &str) -> Result<Vec<String>> {
        if self.sources_by_incarnation.is_none() {
            let mut by: HashMap<String, Vec<String>> = HashMap::new();
            for source in all_sources(self.read)? {
                by.entry(source.incarnation.to_ascii_lowercase())
                    .or_default()
                    .push(source.id);
            }
            self.sources_by_incarnation = Some(by);
        }
        Ok(self
            .sources_by_incarnation
            .as_ref()
            .and_then(|by| by.get(incarnation))
            .cloned()
            .unwrap_or_default())
    }

    /// Whether a page of an incarnation named by slug exists, in a source of that incarnation, and fails the floor: the page an
    /// event names by slug when the page has no lifetime. A page that does not exist hides nothing.
    fn slug_ref_hidden(&mut self, incarnation: &str, slug: &str) -> Result<bool> {
        let key = (incarnation.to_owned(), slug.to_owned());
        if let Some(seen) = self.slug_refs.get(&key) {
            return Ok(*seen);
        }
        let sources = self.sources_of(incarnation)?;
        let mut hidden = false;
        for source in sources {
            if self.slug_hidden(&source, slug)? {
                hidden = true;
                break;
            }
        }
        self.slug_refs.insert(key, hidden);
        Ok(hidden)
    }

    /// Whether a page of the source exists at the slug now (not in the trash) and passes the floor: the slugs of a rename.
    fn slug_live(&mut self, source: &str, slug: &str) -> Result<bool> {
        let key = (source.to_owned(), slug.to_owned());
        if let Some(seen) = self.live_slugs.get(&key) {
            return Ok(*seen);
        }
        let live = match read_page(self.read, source, slug)? {
            Some(page) => {
                page.deleted_at_us.is_none()
                    && !page_hidden_with(self.read, &page, self.floor, &self.owner_only)?
            }
            None => false,
        };
        self.live_slugs.insert(key, live);
        Ok(live)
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

    /// Whether a page an event names by slug in its label fails the floor: the slugs of its own source (the page of its stream when
    /// it has no page lifetime, the label's subject, entity and page slugs, and the pages a bare entity name reads as), and the
    /// `[source, slug]` pairs of a link's label, whose source must be a granted one.
    fn label_pages_hidden(&mut self, e: &EventRecord, named: &refs::Named) -> Result<bool> {
        if e.subject_kind == "fact"
            && e.page_lifetime.is_none()
            && self.slug_hidden(&e.source_id, &e.slug)?
        {
            return Ok(true);
        }
        for slug in &named.own_slugs {
            if self.slug_hidden(&e.source_id, slug)? {
                return Ok(true);
            }
        }
        if let Some(entity) = named.entity_slug.as_deref().filter(|s| !s.contains('/')) {
            for dir in NAME_KEY_PAGE_DIRS {
                if self.slug_hidden(&e.source_id, &format!("{dir}/{entity}"))? {
                    return Ok(true);
                }
            }
        }
        for (source, slug) in &named.label_pages {
            if self.granted.as_ref().is_some_and(|g| !g.contains(source))
                || self.slug_hidden(source, slug)?
            {
                return Ok(true);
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
            live_slugs: HashMap::new(),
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
            "event_type": null, "origin": "live", "trust_tier": "owner", "writer_tier": null,
            "tier_basis": "row", "visibility": "world", "publication_id": PUB, "ord": 0,
            "source_time": null, "valid_from": null, "valid_until": null,
            "value": null, "value_hash": null, "prior_hash": null, "state_hash": "s",
            "cause": "{}", "claim_fp": null, "purged": false, "redacted_fields": null,
        });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        // An event is of a kind the writers append (the table lists it): `<subject kind>.asserted`, or a transition's added event.
        if base["event_type"].is_null() {
            base["event_type"] = match base["subject_kind"].as_str().unwrap() {
                "link_transition" => json!("link.transition_added"),
                kind => json!(format!("{kind}.asserted")),
            };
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
        // Keys are the ones the writers make (refs.rs): a fact key, a take key and link keys, each over the lifetimes.
        let fkey = |name: &str, lifetime: &str| {
            json!(["f", format!("L:{lifetime}"), 2, name, "world"]).to_string()
        };
        let tkey = |claim: &str| json!(["t", format!("L:{L1}"), claim, 0]).to_string();
        let lkey = |from: &str, to: &str| {
            json!([
                "l",
                format!("L:{from}"),
                format!("L:{to}"),
                "mentions",
                null,
                null
            ])
        };
        let hidden = fkey("hidden", L2);
        // A fact on a page with no lifetime: named by slug, and a page that does not exist hides nothing.
        let seen = json!([
            "f",
            format!("S:{}:people/none", incarnation(&store)),
            2,
            "seen",
            "world"
        ])
        .to_string();
        let fact = |key: &str, lifetime: Value| json!({"subject_kind": "fact", "subject_key": key, "page_lifetime": lifetime});
        // Ids 1..=6 are events the caller may not read: a private page's stream, a private event, a take of another
        // holder, a link that names the private page's lifetime and one with a key that is no list.
        event(&store, "a1", fact(&hidden, json!(L2)));
        event(
            &store,
            "a2",
            json!({"subject_kind": "fact", "subject_key": hidden, "visibility": "private"}),
        );
        event(
            &store,
            "a3",
            json!({"subject_kind": "take", "subject_key": tkey("t"), "value": "{\"holder\": \"eve\"}", "page_lifetime": L1}),
        );
        let link =
            |key: &str| json!({"subject_kind": "link", "subject_key": key, "page_lifetime": L1});
        let transition = |key: &str| json!({"subject_kind": "link_transition", "subject_key": key, "page_lifetime": L1});
        event(
            &store,
            "a4",
            transition(&json!(["lt", lkey(L2, L1), "kind", "2026-01-01", "producer"]).to_string()),
        );
        event(&store, "a5", link(&lkey(L1, L2).to_string()));
        event(&store, "a6", link("not a list"));
        // Ids 7..=9 are readable: a fact with no page, a link between open pages, a take of the holder `world`.
        event(&store, "b1", fact(&seen, Value::Null));
        event(
            &store,
            "b2",
            transition(&json!(["lt", lkey(L1, L1), "kind", "2026-01-01", "producer"]).to_string()),
        );
        event(
            &store,
            "b3",
            json!({"subject_kind": "take", "subject_key": tkey("w"), "value": "{\"holder\": \"world\"}", "page_lifetime": L1}),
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
            json!({"subjectKey": hidden}),
            json!({"subjectKeys": [hidden, "no-such-key"]}),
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
    fn an_event_that_names_a_fact_or_take_by_key_is_never_read_remotely() {
        let store = store();
        let open = page(&store, "people/a", json!({}));
        let quarantined = page(&store, "people/q", json!({"quarantine": "x"}));
        mint(&store, L1, "people/a", open);
        mint(&store, L2, "people/q", quarantined);
        let fk = |lifetime: &str, name: &str, visibility: &str| {
            json!(["f", format!("L:{lifetime}"), 2, name, visibility]).to_string()
        };
        let tk = |claim: &str| json!(["t", format!("L:{L1}"), claim, 0]).to_string();
        let held = json!(["h", format!("L:{L1}"), "fact", "abc"]).to_string();
        let ontology = json!(["o", format!("L:{L1}"), "dimension", "hash", null, null]).to_string();
        let fact = |key: &str, extra: Value| {
            let mut base = json!({"subject_kind": "fact", "subject_key": key, "page_lifetime": L1});
            for (k, v) in extra.as_object().unwrap() {
                base[k] = v.clone();
            }
            base
        };
        let take = |claim: &str, holder: &str| json!({"subject_kind": "take", "subject_key": tk(claim), "value": format!("{{\"holder\": \"{holder}\"}}"), "page_lifetime": L1});
        let retier = |names: &str| {
            let cause = json!({"op": "trust.propagation", "inputs": [{"subject_key": names, "event_key": "ab"}]});
            fact(
                &fk(L1, "own", "world"),
                json!({"event_type": "trust.retiered", "value": "{\"from\": \"a\", \"to\": \"b\"}", "cause": cause.to_string()}),
            )
        };
        // Ids 1..=4: a private event of the claim `moved`, a take of eve, a take of world, a plain world fact.
        event(
            &store,
            "a1",
            fact(
                &fk(L1, "moved", "world"),
                json!({"visibility": "private", "claim_fp": "moved"}),
            ),
        );
        event(&store, "a2", take("te", "eve"));
        event(&store, "a3", take("tw", "world"));
        event(&store, "a4", fact(&fk(L1, "ok", "world"), json!({})));
        // Ids 5..=12: retiers whose cause names a fact whose key says private, a fact of a claim a private event carries, a fact on a
        // quarantined page, eve's take, a world fact, a world take, a hold and an ontology key: whoever the subject is, none is read.
        event(&store, "b1", retier(&fk(L1, "x", "private")));
        event(&store, "b2", retier(&fk(L1, "moved", "world")));
        event(&store, "b3", retier(&fk(L2, "q", "world")));
        event(&store, "b4", retier(&tk("te")));
        event(&store, "b5", retier(&fk(L1, "ok", "world")));
        event(&store, "b6", retier(&tk("tw")));
        event(&store, "b7", retier(&held));
        event(&store, "b8", retier(&ontology));
        let ids = |extra: Value| {
            let mut base = json!({"remote": true});
            for (k, v) in extra.as_object().unwrap() {
                base[k] = v.clone();
            }
            pick(&store.read_belief_history_rows(&query(base)).unwrap(), "id")
        };
        assert_eq!(ids(json!({"remote": false})).len(), 12);
        assert_eq!(ids(json!({})), [3, 4].map(Value::from));
        assert_eq!(
            ids(json!({"takesHolders": ["eve"]})),
            [2, 4].map(Value::from)
        );
    }

    #[test]
    fn a_rename_a_summary_and_a_release_are_read_remotely_only_when_they_name_no_other_subject() {
        let store = store();
        let open = page(&store, "people/a", json!({}));
        page(&store, "people/b", json!({}));
        page(&store, "people/p", json!({"visibility": "private"}));
        page(&store, "people/t", json!({}));
        store.soft_delete_page("people/t", Some("default")).unwrap();
        mint(&store, L1, "people/a", open);
        let pk = json!(["p", format!("L:{L1}")]).to_string();
        let page_event = |event_type: &str, value: Value, cause: Value| {
            json!({"subject_kind": "page", "subject_key": pk, "page_lifetime": L1, "event_type": event_type,
                "value": value.to_string(), "cause": cause.to_string()})
        };
        let rename = |old: &str, new: &str| {
            page_event(
                "page.renamed",
                json!({"old_slug": old, "new_slug": new}),
                json!({"op": "sync_rename"}),
            )
        };
        // Id 1 reads: both slugs name a page the caller may read. A vacant old slug, a private page, a deleted page and a summary do not.
        event(&store, "a1", rename("people/a", "people/b"));
        event(&store, "a2", rename("people/gone", "people/b"));
        event(&store, "a3", rename("people/p", "people/b"));
        event(&store, "a4", rename("people/a", "people/t"));
        event(
            &store,
            "a5",
            page_event(
                "trust.retiered",
                json!({"summary": true, "subjects": 3, "to": {"unknown": 3}}),
                json!({"op": "trust_backfill", "manifest": true}),
            ),
        );
        event(
            &store,
            "a6",
            page_event(
                "redaction.released",
                json!({"releases": [{"field": "fact", "purge_request": "pr", "released_hash": "h"}]}),
                json!({"op": "purge_release", "released_by": "o"}),
            ),
        );
        let all = store
            .read_belief_history_rows(&query(json!({"remote": false})))
            .unwrap();
        assert_eq!(all.len(), 6);
        let remote = store
            .read_belief_history_rows(&query(json!({"remote": true})))
            .unwrap();
        assert_eq!(pick(&remote, "id"), [1].map(Value::from));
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
