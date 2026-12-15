//! The managed writer guard: the store's copy of the SQL engines' `managed_writer_guard` trigger
//! (`gbrain_require_managed_writer()`, src/core/persistence/writer-guard-schema.ts) and of the drain
//! lease fence a coordinated write holds (`assertDrainLease`, src/core/sync-lease.ts). It is a domain
//! invariant of the store: every `Store::write` run goes through [`ScopeGuardWriter`] (the write chain
//! in `lib.rs`), so no member and no TypeScript wrapper can write a guarded row around it.
//!
//! Two checks, both in the write run that changes the row, both read again by every run (a retried
//! OCC attempt, each statement of a transaction):
//!
//! 1. Scope. On a managed brain (the brain mode record, `persistence/worktrees/release.rs`, is
//!    `enabled`) a change to a guarded row needs the row's source in `gbrain.write_sources`, a
//!    git-canonical source also `gbrain.git_protocol = 1`, and a source topology change
//!    `gbrain.topology_change = on`. The settings live in the write context with the trust settings
//!    (`write_trust.rs`); the run takes a [`WriteScope`] of them when it starts.
//! 2. Lease. Each drain lease fence the transaction passed (`syncStoreRows('lease_fence')` with a
//!    row) is recorded in its write context; a savepoint rollback drops the fences passed inside
//!    it, as Postgres drops that subtransaction's row lock. Every guarded write then reads the lock again through
//!    the run's own write handle at the run's clock, so a lock the transaction itself acquired or
//!    renewed counts, as on Postgres: a lock that expired, was released or was taken by another
//!    holder refuses `lease_lost` and the run writes nothing. The read joins the run's read set, so
//!    a lock change another writer commits meanwhile fails the run's commit (`write_conflict`) and
//!    the retry reads the lock again. On Postgres the fence's `FOR KEY SHARE` row lock keeps the
//!    lock in place until the transaction ends, so the re-check never refuses there; here it is
//!    what a run that lost the lock between attempts meets.
//!
//! The guarded rows, by key:
//!
//! | Table | Key | Source |
//! |---|---|---|
//! | `pages` | `P source NUL slug` (a page field the trigger compares changed) | the record's `source_id` |
//! | `tags` | `P source NUL slug` (only `tags` / `tag_sources`, and the `knowledge_revision` a tag change advances, changed) | the page's |
//! | `pages` (`body_generation`) | `b 0x05 page_id` | the page's |
//! | `slug_aliases` | `k 0x01 source NUL alias` | the key's |
//! | `page_aliases` | `k 0x02 source NUL ...` | the key's |
//! | `facts` | `F 0x01 id` | the record's `source_id` |
//! | `takes` | `A 0x01 id` | the page's (`page_id`) |
//! | `timeline_entries` | `E page_id ...` | the page's |
//! | `sources` | `S id` | the record's `id` |
//! | `page_segment_texts` | `b 0x01 source NUL sha256` | the key's |
//! | `page_body_manifest` | `b 0x02 page_id ...` | the record's `sourceId` (it can differ from the page's) |
//!
//! The rules follow the trigger in its order: a page update that changes none of the compared
//! fields, a fact or take update that changes only embedding, attribution or write-origin fields,
//! and a source update that changes only unguarded fields pass; a source checkpoint (`last_commit`,
//! `last_sync_at`, `newest_content_at`) needs its source in scope; any other source change needs
//! the topology flag; every other row needs its target (and old) source in scope, then the git
//! protocol for a git-canonical source.
//!
//! The refusal is `managed_writer_guard`; its message is JSON `{message, table, constraint,
//! detail}` with the trigger's text, table, constraint and DETAIL (jsonb text), which the engine
//! turns into the error Postgres raises (src/core/rust-engine/store-errors.ts).
//!
//! Differences from the trigger, each on purpose:
//! - A put that stores the bytes already stored changes no row and passes (Postgres fires the
//!   trigger on an `UPDATE` that sets equal values).
//! - A page rename or source move is a delete of the old key and an insert of the new one, each
//!   checked on its own source: the trigger checks one `UPDATE` on both.
//! - A body state with no page yet passes: the page's own insert is checked.
//! - The `unreadable_state` branches cannot happen: the store has no row-level security.
//! - `gbrain.write_sources` that is not JSON is kept as set, as `set_config` keeps it. A guarded
//!   write then reads it as no source and refuses `managed_writer_guard` (`allowlist` or
//!   `checkpoint`, `allowed: []`), where the trigger raises `22P02` at its `::jsonb` cast. No
//!   gbrain caller sets such text: each sets `JSON.stringify` output.
//!
//! A member that runs SQL which sets one of the settings inside its own statement (the backup
//! restore sets `gbrain.topology_change`) opens a [`grant`] around its writes.
//!
//! Keys: none of its own. It reads the brain mode record, the page, source and lock records.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use crate::cli_reads::pg_text::jsonb_text;
use crate::error::{LEASE_LOST, MANAGED_WRITER_GUARD, Result, StoreError};
use crate::kv::{KvRead, KvWrite};
use crate::{keys, pages};

/// `gbrain.write_sources`: the JSON list of the sources the writer publishes.
pub const WRITE_SOURCES: &str = "gbrain.write_sources";
/// `gbrain.git_protocol`: `1` when the writer declares the git-canonical protocol.
pub const GIT_PROTOCOL: &str = "gbrain.git_protocol";
/// `gbrain.topology_change`: `on` while writer administration changes the source topology.
pub const TOPOLOGY_CHANGE: &str = "gbrain.topology_change";

/// The three scope settings the write context keeps next to the trust settings.
pub const WRITE_SCOPE_SETTINGS: [&str; 3] = [WRITE_SOURCES, GIT_PROTOCOL, TOPOLOGY_CHANGE];

/// What one write run reads from the write context when it starts.
#[derive(Clone, Default)]
pub(crate) struct WriteScope {
    /// `COALESCE(NULLIF(current_setting('gbrain.write_sources', true), ''), '[]')::jsonb`.
    allowed: Value,
    git_protocol: bool,
    topology_change: bool,
    /// The drain lease fences the transaction passed.
    fences: Vec<(String, String)>,
    now: i64,
}

impl WriteScope {
    /// The scope of a run: the three settings' text (`None` when never set), the recorded fences
    /// and the run's clock.
    pub(crate) fn new(
        settings: [Option<&str>; 3],
        fences: Vec<(String, String)>,
        now: i64,
    ) -> Self {
        let [sources, git, topology] = settings;
        let allowed = match sources {
            None | Some("") => json!([]),
            // Kept as set; text that is not JSON allows nothing (the trigger raises at `::jsonb`).
            Some(text) => serde_json::from_str(text).unwrap_or_else(|_| json!([])),
        };
        Self {
            allowed,
            git_protocol: git == Some("1"),
            topology_change: topology == Some("on"),
            fences,
            now,
        }
    }

    /// jsonb `allowed ? source`: a string element of an array, a key of an object, or the string.
    fn allows(&self, source: &str) -> bool {
        match &self.allowed {
            Value::Array(items) => items.iter().any(|v| v.as_str() == Some(source)),
            Value::Object(map) => map.contains_key(source),
            Value::String(s) => s == source,
            _ => false,
        }
    }

    fn topology(&self) -> bool {
        self.topology_change || grant::topology()
    }

    /// Reads every recorded fence again through `run`, the run's own write handle (its own lock
    /// writes included; the reads join its read set): `lease_lost` for the first lock whose live
    /// token is not the recorded one.
    fn check_fences(&self, run: &dyn KvRead) -> Result<()> {
        for (lock, token) in &self.fences {
            let live = crate::jobs::live_lock_token(run, lock, self.now)?;
            if !live.is_some_and(|t| t.eq_ignore_ascii_case(token)) {
                return Err(StoreError::new(LEASE_LOST, lock.clone()));
            }
        }
        Ok(())
    }
}

/// The guarded tables, as the trigger names them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Row {
    Page,
    BodyState,
    SlugAlias,
    PageAlias,
    Fact,
    Take,
    Timeline,
    Source,
    SegmentText,
    BodyManifest,
}

fn classify(key: &[u8]) -> Option<Row> {
    let (&tag, rest) = key.split_first()?;
    match (tag, rest.first().copied()) {
        (keys::PAGE, _) => Some(Row::Page),
        (keys::SOURCE, _) => Some(Row::Source),
        (keys::TIMELINE, _) if rest.len() >= 8 => Some(Row::Timeline),
        (keys::FACT, Some(0x01)) if rest.len() == 9 => Some(Row::Fact),
        (keys::TAKE, Some(0x01)) if rest.len() == 9 => Some(Row::Take),
        (keys::ALIAS, Some(0x01)) => Some(Row::SlugAlias),
        (keys::ALIAS, Some(0x02)) => Some(Row::PageAlias),
        (keys::PAGE_BODY, Some(0x01)) => Some(Row::SegmentText),
        (keys::PAGE_BODY, Some(0x02)) if rest.len() >= 9 => Some(Row::BodyManifest),
        (keys::PAGE_BODY, Some(crate::page_body::BODY)) if rest.len() == 9 => Some(Row::BodyState),
        _ => None,
    }
}

/// The text up to the first NUL of `bytes`.
fn text_part(bytes: &[u8]) -> Option<String> {
    let end = bytes.iter().position(|b| *b == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end]).ok().map(str::to_string)
}

fn be_id(bytes: &[u8]) -> Option<u64> {
    bytes
        .get(..8)
        .and_then(|b| b.try_into().ok())
        .map(u64::from_be_bytes)
}

fn decode(bytes: Option<&[u8]>) -> Result<Option<Value>> {
    bytes
        .map(|b| crate::jsonb::plain::from_record_slice(b).map_err(StoreError::from))
        .transpose()
}

fn field<'v>(row: &'v Option<Value>, name: &str) -> Option<&'v Value> {
    row.as_ref().and_then(|r| r.get(name))
}

fn text_field(row: &Option<Value>, name: &str) -> Option<String> {
    field(row, name).and_then(Value::as_str).map(str::to_string)
}

/// `IS NOT DISTINCT FROM` over named fields, an absent field read as null.
fn same(old: &Option<Value>, new: &Option<Value>, names: &[&str]) -> bool {
    names.iter().all(|name| {
        field(old, name).unwrap_or(&Value::Null) == field(new, name).unwrap_or(&Value::Null)
    })
}

/// A row with the named top-level fields (and `trust.write_origin` for a take) removed. A take's
/// `trust` left with only the default tier (null, the column default `unknown`) is removed too, as
/// the take record omits it: an origin-only update of a default-tier take compares equal.
fn stripped(row: &Option<Value>, names: &[&str]) -> Option<Value> {
    let mut row = row.clone()?;
    if let Some(map) = row.as_object_mut() {
        for name in names {
            map.remove(*name);
        }
        if let Some(Value::Object(trust)) = map.get_mut("trust") {
            trust.remove("write_origin");
            if trust.get("trust_tier").is_some_and(Value::is_null) {
                trust.remove("trust_tier");
            }
            if trust.is_empty() {
                map.remove("trust");
            }
        }
    }
    Some(row)
}

/// The old and new row as the store decodes them, written back: a field a record stored before the
/// field existed lacks reads as its storage default, as it does on the Postgres column. When either
/// row does not decode, both are compared as stored.
fn decoded<T: serde::de::DeserializeOwned + serde::Serialize>(
    old: &Option<Value>,
    new: &Option<Value>,
) -> (Option<Value>, Option<Value>) {
    let decode = |row: &Option<Value>| -> Option<Value> {
        let record = serde_json::from_value::<T>(row.clone()?).ok()?;
        serde_json::to_value(record).ok()
    };
    match (decode(old), decode(new)) {
        (Some(old), Some(new)) => (Some(old), Some(new)),
        _ => (old.clone(), new.clone()),
    }
}

/// The page fields the trigger compares on a pages `UPDATE`.
const PAGE_FIELDS: [&str; 11] = [
    "source_id",
    "slug",
    "type",
    "page_kind",
    "title",
    "compiled_truth",
    "timeline",
    "frontmatter",
    "deleted_at_us",
    "knowledge_revision",
    "trust_tier",
];
/// [`PAGE_FIELDS`] without `knowledge_revision`, which a tag change advances.
const PAGE_CONTENT_FIELDS: [&str; 10] = [
    "source_id",
    "slug",
    "type",
    "page_kind",
    "title",
    "compiled_truth",
    "timeline",
    "frontmatter",
    "deleted_at_us",
    "trust_tier",
];
/// The fields that are the page's `tags` rows.
const TAG_FIELDS: [&str; 2] = ["tags", "tag_sources"];
/// A fact update that changes only these is an embedding, retrieval or attribution projection.
const FACT_PROJECTION: [&str; 6] = [
    "embedding",
    "embedding_model",
    "embedded_text_hash",
    "embedded_at_us",
    "write_origin",
    "receipt",
];
/// The same for a take (`trust.write_origin` is removed with them).
const TAKE_PROJECTION: [&str; 2] = ["updated_at_us", "receipt"];
/// A source update that keeps these is no topology change.
const SOURCE_IDENTITY: [&str; 4] = ["id", "incarnation", "local_path", "archived"];
/// A source update that changes these is a checkpoint.
const SOURCE_CHECKPOINT: [&str; 3] = ["last_commit", "last_sync_at_us", "newest_content_at_us"];

fn refusal(message: &str, table: &str, constraint: &str, detail: Value) -> StoreError {
    StoreError::new(
        MANAGED_WRITER_GUARD,
        json!({
            "message": message,
            "table": table,
            "constraint": constraint,
            "detail": jsonb_text(&detail),
        })
        .to_string(),
    )
}

/// A store write handle that checks every change to a guarded row (the module doc). The write
/// chain in `lib.rs` puts it right under the keyword indexing writer, over the access flag writer.
pub(crate) struct ScopeGuardWriter<'a> {
    inner: &'a mut dyn KvWrite,
    scope: &'a WriteScope,
    managed: Option<bool>,
    fenced: bool,
}

impl<'a> ScopeGuardWriter<'a> {
    pub(crate) fn new(inner: &'a mut dyn KvWrite, scope: &'a WriteScope) -> Self {
        Self {
            inner,
            scope,
            managed: None,
            fenced: false,
        }
    }

    fn managed(&mut self) -> Result<bool> {
        if let Some(managed) = self.managed {
            return Ok(managed);
        }
        let managed = crate::persistence::brain_managed_in(&*self.inner)?;
        self.managed = Some(managed);
        Ok(managed)
    }

    fn page_source(&self, page_id: Option<u64>) -> Result<Option<String>> {
        match page_id {
            Some(id) => Ok(pages::read_page_by_id(&*self.inner, id)?.map(|p| p.source_id)),
            None => Ok(None),
        }
    }

    fn source_is_git(&self, source: Option<&str>) -> Result<bool> {
        let Some(source) = source else {
            return Ok(false);
        };
        Ok(crate::sources::read_source(&*self.inner, source)?
            .is_some_and(|s| s.config.get("canonical").and_then(Value::as_str) == Some("git")))
    }

    fn check(
        &mut self,
        row: Row,
        key: &[u8],
        old: Option<&[u8]>,
        new: Option<&[u8]>,
    ) -> Result<()> {
        // The page upsert's INSERT attempt is checked even when it rewrites the same bytes.
        let upsert = row == Row::Page && grant::upsert(key);
        if old == new && !upsert {
            return Ok(());
        }
        if !self.fenced {
            self.scope.check_fences(&*self.inner)?;
            self.fenced = true;
        }
        if !self.managed()? {
            return Ok(());
        }
        let op = match (old.is_some(), new.is_some()) {
            (false, true) => "INSERT",
            (true, true) => "UPDATE",
            _ => "DELETE",
        };
        let (old_row, new_row) = match row {
            // The segment body never becomes JSON; the key holds its source.
            Row::SegmentText | Row::PageAlias | Row::SlugAlias => (None, None),
            _ => (decode(old)?, decode(new)?),
        };
        let row_data = if op == "DELETE" { &old_row } else { &new_row };
        let mut table = match row {
            Row::Page | Row::BodyState => "pages",
            Row::SlugAlias => "slug_aliases",
            Row::PageAlias => "page_aliases",
            Row::Fact => "facts",
            Row::Take => "takes",
            Row::Timeline => "timeline_entries",
            Row::Source => "sources",
            Row::SegmentText => "page_segment_texts",
            Row::BodyManifest => "page_body_manifest",
        };
        let mut op = op;
        let (target, old_source): (Option<String>, Option<String>);
        match row {
            // `INSERT ... ON CONFLICT DO UPDATE`: Postgres runs the BEFORE INSERT trigger first, so
            // the page's own upsert is an INSERT with no old source and no UPDATE exemption, also
            // when only unguarded fields (the origin, dates, chunks) change.
            Row::Page if upsert => {
                op = "INSERT";
                target = text_field(row_data, "source_id");
                old_source = None;
            }
            Row::Page => {
                let tags_changed = !same(&old_row, &new_row, &TAG_FIELDS);
                if op == "UPDATE" && same(&old_row, &new_row, &PAGE_FIELDS) && !tags_changed {
                    return Ok(());
                }
                // A tag change also advances the page revision (`tags_knowledge_revision`, an AFTER
                // trigger): Postgres refuses the `tags` row before that page update runs.
                if op == "UPDATE" && tags_changed && same(&old_row, &new_row, &PAGE_CONTENT_FIELDS)
                {
                    // Only the page's tags changed: rows of `tags`, whose source is the page's.
                    table = "tags";
                    op = tag_op(&old_row, &new_row);
                    target = text_field(&new_row, "source_id");
                    old_source = None;
                } else {
                    target = text_field(row_data, "source_id");
                    old_source = if op == "UPDATE" {
                        text_field(&old_row, "source_id")
                    } else {
                        None
                    };
                }
            }
            Row::BodyState => {
                let generation = |r: &Option<Value>| {
                    field(r, "body_generation")
                        .and_then(Value::as_i64)
                        .unwrap_or(0)
                };
                if generation(&old_row) == generation(&new_row) {
                    return Ok(());
                }
                op = "UPDATE";
                let source = self.page_source(be_id(&key[2..]))?;
                if source.is_none() {
                    // No page yet (its insert is checked) or no page any more (a cascade).
                    return Ok(());
                }
                target = source.clone();
                old_source = source;
            }
            Row::Fact => {
                type Fact = crate::facts::FactRecord;
                let (old_record, new_record) = decoded::<Fact>(&old_row, &new_row);
                if op == "UPDATE"
                    && stripped(&old_record, &FACT_PROJECTION)
                        == stripped(&new_record, &FACT_PROJECTION)
                {
                    return Ok(());
                }
                target = text_field(row_data, "source_id");
                old_source = if op == "UPDATE" {
                    text_field(&old_row, "source_id")
                } else {
                    None
                };
            }
            Row::Take => {
                type Take = crate::takes::TakeRecord;
                let (old_record, new_record) = decoded::<Take>(&old_row, &new_row);
                if op == "UPDATE"
                    && stripped(&old_record, &TAKE_PROJECTION)
                        == stripped(&new_record, &TAKE_PROJECTION)
                {
                    return Ok(());
                }
                let page = |r: &Option<Value>| field(r, "page_id").and_then(Value::as_u64);
                target = self.page_source(page(row_data))?;
                old_source = if op == "UPDATE" {
                    self.page_source(page(&old_row))?
                } else {
                    None
                };
            }
            Row::Timeline => {
                target = self.page_source(be_id(&key[1..]))?;
                old_source = if op == "UPDATE" { target.clone() } else { None };
            }
            // The trigger reads the manifest row's own `source_id`, which `stageManifestRows`
            // does not tie to the page's source.
            Row::BodyManifest => {
                target = text_field(row_data, "sourceId");
                old_source = if op == "UPDATE" {
                    text_field(&old_row, "sourceId")
                } else {
                    None
                };
            }
            Row::SlugAlias | Row::PageAlias | Row::SegmentText => {
                target = text_part(&key[2..]);
                old_source = if op == "UPDATE" { target.clone() } else { None };
            }
            Row::Source => return self.check_source(op, &old_row, &new_row),
        }
        // Cascaded projection removal after the already-guarded parent deletion.
        if target.is_none() && op == "DELETE" {
            return Ok(());
        }
        let in_scope = |s: &Option<String>| s.as_deref().is_some_and(|s| self.scope.allows(s));
        let relationship = if target.is_none() {
            Some("missing_source")
        } else if !in_scope(&target) {
            Some("different_source")
        } else if old_source.is_some() && !in_scope(&old_source) {
            Some("old_source_outside")
        } else {
            None
        };
        if let Some(relationship) = relationship {
            return Err(refusal(
                "writer_coordinator_required: canonical writer must use the persistence coordinator",
                table,
                "managed_writer_guard:allowlist",
                json!({
                    "op": op,
                    "relationship": relationship,
                    "target_source": target,
                    "old_source": old_source,
                    "allowed": self.scope.allowed,
                }),
            ));
        }
        if !self.scope.git_protocol
            && (self.source_is_git(target.as_deref())?
                || self.source_is_git(old_source.as_deref())?)
        {
            return Err(refusal(
                "git_protocol_required: this source is git-canonical and the writer does not declare the git protocol",
                table,
                "git_canonical_fence:mutation",
                json!({ "op": op, "target_source": target, "old_source": old_source }),
            ));
        }
        Ok(())
    }

    /// The trigger's `sources` branch.
    fn check_source(&self, op: &str, old: &Option<Value>, new: &Option<Value>) -> Result<()> {
        if op == "UPDATE" && same(old, new, &SOURCE_IDENTITY) {
            if same(old, new, &SOURCE_CHECKPOINT) {
                return Ok(());
            }
            let id = text_field(new, "id");
            if !id.as_deref().is_some_and(|id| self.scope.allows(id)) {
                return Err(refusal(
                    "writer_coordinator_required: source checkpoints require canonical owner publication",
                    "sources",
                    "managed_writer_guard:checkpoint",
                    json!({
                        "op": op,
                        "relationship": "checkpoint_outside_owner",
                        "target_source": id,
                        "old_source": text_field(old, "id"),
                        "allowed": self.scope.allowed,
                    }),
                ));
            }
            return Ok(());
        }
        if !self.scope.topology() {
            let row_data = if op == "DELETE" { old } else { new };
            return Err(refusal(
                "writer_coordinator_required: source topology must be drained and changed through writer administration",
                "sources",
                "managed_writer_guard:topology",
                json!({
                    "op": op,
                    "relationship": "topology_outside_administration",
                    "target_source": text_field(row_data, "id"),
                    "old_source": text_field(old, "id"),
                }),
            ));
        }
        Ok(())
    }
}

/// The `tags` operation a change of a page's tag fields is: rows added, removed or changed.
fn tag_op(old: &Option<Value>, new: &Option<Value>) -> &'static str {
    let tags = |r: &Option<Value>| -> BTreeSet<String> {
        field(r, "tags")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };
    let (before, after) = (tags(old), tags(new));
    if !after.is_subset(&before) {
        "INSERT"
    } else if after != before {
        "DELETE"
    } else {
        "UPDATE"
    }
}

impl KvRead for ScopeGuardWriter<'_> {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.inner.get(key)
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        self.inner.scan(start, end, reverse, f)
    }
}

impl KvWrite for ScopeGuardWriter<'_> {
    fn put(&mut self, key: &[u8], value: &[u8]) -> Result<()> {
        if let Some(row) = classify(key) {
            let old = self.inner.get(key)?;
            self.check(row, key, old.as_deref(), Some(value))?;
        } else if crate::persistence::is_brain_mode_key(key) {
            self.managed = None;
        }
        self.inner.put(key, value)
    }

    fn delete(&mut self, key: &[u8]) -> Result<()> {
        if let Some(row) = classify(key) {
            if let Some(old) = self.inner.get(key)? {
                self.check(row, key, Some(&old), None)?;
            }
        } else if crate::persistence::is_brain_mode_key(key) {
            self.managed = None;
        }
        self.inner.delete(key)
    }

    fn commit(self: Box<Self>) -> Result<u64> {
        Err(StoreError::new(
            crate::error::INVALID_STATE,
            "a store write handle commits with its write, not on its own",
        ))
    }

    fn allocate(&mut self, key: &[u8], count: u64) -> Result<u64> {
        self.inner.allocate(key, count)
    }

    fn raise_counter(&mut self, key: &[u8], value: u64) -> Result<()> {
        self.inner.raise_counter(key, value)
    }

    fn add_i64(&mut self, key: &[u8], delta: i64) -> Result<()> {
        self.inner.add_i64(key, delta)
    }

    fn counter_below(&mut self, key: &[u8], cap: i64) -> Result<Option<i64>> {
        self.inner.counter_below(key, cap)
    }
}

/// A scope a store member grants its own writes, for the statement a SQL engine runs with a
/// setting it sets itself (`set_config(..., true)` inside the member's SQL). It lasts until the
/// returned [`grant::Scope`] drops, on this thread only.
pub(crate) mod grant {
    use std::cell::{Cell, RefCell};
    use std::thread::LocalKey;

    thread_local! {
        static TOPOLOGY: Cell<bool> = const { Cell::new(false) };
        static UPKEEP_HELD: Cell<bool> = const { Cell::new(false) };
        static UPSERT: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
    }

    /// Restores the enclosing grant when dropped.
    pub(crate) struct Scope(&'static LocalKey<Cell<bool>>, bool);

    impl Drop for Scope {
        fn drop(&mut self) {
            let outer = self.1;
            self.0.with(|g| g.set(outer));
        }
    }

    fn enter(key: &'static LocalKey<Cell<bool>>) -> Scope {
        Scope(key, key.with(|g| g.replace(true)))
    }

    /// `set_config('gbrain.topology_change', 'on', true)` for the writes until the scope drops.
    pub(crate) fn topology_change() -> Scope {
        enter(&TOPOLOGY)
    }

    pub(super) fn topology() -> bool {
        TOPOLOGY.with(Cell::get)
    }

    /// Holds the keyword pre-fold (`keyword/index_writer.rs`) for the writes until the scope drops.
    /// A write that must change only the records it names (a restore's one transaction,
    /// `restore.rs`) takes it: its flush still stages every touched document, so the index stays
    /// in step with the records, but runs no upkeep step, so no pending record of another document
    /// is moved into its postings. Results never change either way (`keyword/prefold.rs`).
    pub(crate) fn keyword_upkeep_hold() -> Scope {
        enter(&UPKEEP_HELD)
    }

    pub(crate) fn keyword_upkeep_held() -> bool {
        UPKEEP_HELD.with(Cell::get)
    }

    /// Restores the enclosing page upsert when dropped.
    pub(crate) struct UpsertScope(Option<Vec<u8>>);

    impl Drop for UpsertScope {
        fn drop(&mut self) {
            let outer = self.0.take();
            UPSERT.with(|g| *g.borrow_mut() = outer);
        }
    }

    /// The page write is `INSERT ... ON CONFLICT (source_id, slug) DO UPDATE` (`engine-sql/pages.ts`):
    /// the trigger sees the INSERT first, so a write of the page record at `key` until the scope
    /// drops is checked as an INSERT with no old source. Other page records keep their own rules.
    pub(crate) fn page_upsert(key: Vec<u8>) -> UpsertScope {
        UpsertScope(UPSERT.with(|g| g.borrow_mut().replace(key)))
    }

    pub(super) fn upsert(key: &[u8]) -> bool {
        UPSERT.with(|g| g.borrow().as_deref() == Some(key))
    }
}

#[cfg(test)]
mod decode_tests {
    use super::*;

    #[test]
    fn a_reserved_key_holding_a_string_is_not_raw_json() {
        let bytes = br#"{"frontmatter":{"$serde_json::private::RawValue":"0"}}"#;
        let row = decode(Some(bytes)).unwrap().unwrap();
        assert_eq!(row["frontmatter"]["$serde_json::private::RawValue"], "0");
    }
}

#[cfg(test)]
mod tests;
