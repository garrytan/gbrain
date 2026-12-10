//! The shadow seed: `importRelation(seedId, relation, rows)` copies rows another engine holds
//! (PGLite or Postgres, read in one snapshot by `gbrain engine shadow seed`) into this store, with
//! their ids, timestamps, revisions, incarnations and source ids as they are. Each call is one write
//! transaction and goes through the family writers, so every index key a family keeps is written as
//! its own writes write it, and every id counter is raised past the highest id copied.
//!
//! A seed is claimed by its id. The first call writes the manifest `M shadow_seed`
//! ([`SeedManifest`]) and is refused unless the store is fresh: only the records a new store holds
//! (`Mformat`, `Cversion`, `Sdefault`). A later call is refused unless it carries the same seed id,
//! so a second seed never lands on top of a first, and a retried batch of the same seed skips the
//! rows it already stored.
//!
//! Rows carry each column as the Postgres text of its value ([`decode`]). The caller imports the
//! relations in dependency order ([`plan`]); a row whose source or page is missing is an error.
//! What the store does not keep is reported, not dropped silently: `unmapped_columns` names the
//! columns that held a value other than their default, and `losses` counts the rows and values the
//! seed could not carry. See rust/docs/store/seed.md.

mod chronicle;
mod core;
mod decide;
mod decode;
#[cfg(test)]
mod exact_numbers_tests;
mod follow;
mod format_5;
#[cfg(test)]
mod format_tests;
mod history;
#[cfg(test)]
mod kept_class_tests;
mod not_copied;
#[cfg(test)]
mod number_text_tests;
#[cfg(test)]
mod older_build_tests;
mod privacy;
mod spend;
mod state;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod v0_60_766_tests;
mod wake;

pub use decode::SeedRow;
pub(crate) use format_5::carry_over as carry_over_format_5;

/// What a person runs to replace a shadow store this build will not open (`src/shadow/seed.ts`
/// `RESEED_STEPS`).
pub const RESEED_STEPS: &str = "gbrain engine shadow stop --delete (deletes the store, ledger and reports), then gbrain engine shadow seed, then gbrain engine shadow start --plan, then gbrain engine shadow start --yes --expect <plan_hash> to turn shadow mode on again";
pub(crate) use follow::relation_digest_stream_until;
pub(crate) use follow::row_mark_dropped;
pub use follow::{
    AllocatorCheck, DigestInput, EntryInfo, FactFingerprints, FollowResult, IntervalDigest,
    KeyInput, MAX_ENTRIES, UNSUPPORTED, relation_digest_stream,
};
pub use not_copied::{GapRows, LossKind, NOT_COPIED, NotCopied};

use crate::error::{
    CONSTRAINT_VIOLATION, INVALID_ARGUMENT, INVALID_STATE, Result, STORE_IO, StoreError,
};
use crate::kv::{KvRead, KvWrite, scan_prefix};
use crate::pages::{PageRecord, read_page_by_id};
use crate::sources::{read_source, source_key};
use crate::trust::{TrustTier, WriteTrust};
use crate::{Store, StoredFormat, format, get_json, keys, put_json};
use decode::Row;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The manifest's meta key (`M shadow_seed`).
pub const MANIFEST: &str = "shadow_seed";

/// The relations a seed copies, in the order the caller imports them: each group's relations in
/// its own order, groups in this order. A relation names only rows of relations before it.
const GROUPS: &[&[(&str, &Relation)]] = &[
    core::RELATIONS,
    privacy::RELATIONS,
    history::RELATIONS,
    spend::RELATIONS,
    decide::RELATIONS,
    wake::RELATIONS,
    chronicle::RELATIONS,
    state::RELATIONS,
];

/// One relation of the seed plan.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RelationPlan {
    /// The primary table, and the relation name `importRelation` takes.
    pub relation: &'static str,
    /// The primary key columns: the caller reads the table in this order, in keyset batches.
    pub key: &'static [&'static str],
    /// Whether the follow calls can delete and replace rows of the relation (`false`: they refuse
    /// with `unsupported`).
    pub removable: bool,
}

/// The seed plan: the relations it copies, the tables it carries inside them, and the tables it
/// leaves behind on purpose. Every other primary table is a gap.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SeedPlan {
    pub relations: Vec<RelationPlan>,
    /// `(table, relation)`: a table whose rows ride in the rows of `relation`.
    pub carried: Vec<(&'static str, &'static str)>,
    pub not_copied: &'static [NotCopied],
    /// Columns of copied relations that the store cannot keep yet: a row with a non-null value
    /// there is counted as the gap `gap`, so a swap is refused while one exists.
    pub gap_columns: &'static [GapColumn],
}

/// A column of a copied relation whose non-null values the store does not keep yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct GapColumn {
    pub table: &'static str,
    pub column: &'static str,
    pub gap: &'static str,
}

/// The columns the store does not keep yet. The raw frontmatter text comes with the frontmatter
/// format work; until the page family stores it, a page or version that has it is a gap.
pub const GAP_COLUMNS: &[GapColumn] = &[
    GapColumn {
        table: "page_versions",
        column: "frontmatter_raw",
        gap: "page_versions.frontmatter_raw",
    },
    GapColumn {
        table: "pages",
        column: "frontmatter_raw",
        gap: "pages.frontmatter_raw",
    },
];

/// Tables read as columns of a relation's rows.
const CARRIED: &[(&str, &str)] = &[("page_projection_jobs", "pages")];

/// The seed plan, relations in import order.
pub fn plan() -> SeedPlan {
    SeedPlan {
        relations: relations()
            .map(|(relation, spec)| RelationPlan {
                relation,
                key: spec.key,
                removable: follow::removable(relation),
            })
            .collect(),
        carried: CARRIED.to_vec(),
        not_copied: NOT_COPIED,
        gap_columns: GAP_COLUMNS,
    }
}

fn relations() -> impl Iterator<Item = (&'static str, &'static Relation)> {
    GROUPS.iter().flat_map(|group| group.iter().copied())
}

/// The seed that owns the store, with what each relation's calls stored so far.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SeedManifest {
    pub seed_id: String,
    /// Versioned source fingerprint semantics. Missing metadata is unsafe for a seeded store.
    #[serde(default)]
    pub fingerprint_context: Option<String>,
    pub started_at_us: i64,
    #[serde(default)]
    pub relations: BTreeMap<String, RelationCounts>,
}

/// Running totals of one relation in the manifest.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RelationCounts {
    pub imported: u64,
    pub skipped: u64,
    pub dropped: u64,
}

/// What one `importRelation` call did.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ImportResult {
    /// Rows stored (for `sources` and `config`, also rows that replaced a different stored value).
    pub imported: u64,
    /// Rows the store already held under the same key: a retried batch.
    pub skipped: u64,
    /// Rows the store cannot hold; `losses` names why.
    pub dropped: u64,
    /// Columns that held a value other than their default in some row and that the store does not
    /// keep, sorted.
    pub unmapped_columns: Vec<String>,
    /// Dropped rows and values the store could not carry, by reason.
    pub losses: BTreeMap<String, u64>,
}

/// What one row did.
enum Outcome {
    Imported,
    Skipped,
    Dropped(&'static str),
}

/// What a column is to the seed.
enum Column {
    /// The store keeps it.
    Kept,
    /// Postgres derives it from kept columns (`search_vector`); the store derives its own.
    Derived,
    /// The store does not keep it: a value other than this default (`None`: any value) is reported.
    Unmapped(Option<&'static str>),
}

use Column::{Derived, Kept, Unmapped};

type Importer = fn(&mut dyn KvWrite, &Row, &mut Losses) -> Result<Outcome>;

/// Losses of values in rows that were stored.
#[derive(Default)]
struct Losses(BTreeMap<String, u64>);

impl Losses {
    fn add(&mut self, reason: &str) {
        *self.0.entry(reason.to_owned()).or_default() += 1;
    }
}

struct Relation {
    /// The primary key columns, in the order the caller reads the table.
    key: &'static [&'static str],
    columns: &'static [(&'static str, Column)],
    import: Importer,
}

/// The trust context of a seed write: rows keep the tiers and origins the other engine stored,
/// as a backfill that may carry any tier.
fn seed_trust() -> WriteTrust {
    WriteTrust {
        backfill: true,
        promotion: Some(TrustTier::UserConfirmed),
        ..Default::default()
    }
}

impl Store {
    /// Installs source fingerprint semantics under the same ownership claim as a seed import.
    /// Retrying the same value is safe; a conflicting value is refused.
    pub fn configure_seed_fingerprint_context(&self, seed_id: &str, context: &str) -> Result<()> {
        let context = crate::withdrawal_context::SeedFingerprintContext::parse(context)?;
        check_seed_id(seed_id)?;
        self.write_as(seed_trust(), |tx| {
            // A manifest that already existed without context is historical, unknown state.
            // Do not let a later caller reclassify it from a locale guess.
            let prior = get_json::<SeedManifest>(&*tx, &keys::meta(MANIFEST))?;
            let mut manifest = claim(tx, seed_id)?;
            match prior {
                None => manifest.fingerprint_context = Some(context.version().to_owned()),
                Some(prior) => match prior.fingerprint_context.as_deref() {
                    Some(value) if value == context.version() => {}
                    Some(value) => {
                        return Err(StoreError::new(
                            INVALID_STATE,
                            format!(
                                "shadow_seed: seed {seed_id} already uses fingerprint context {value:?} and refuses {:?}",
                                context.version()
                            ),
                        ));
                    }
                    None => {
                        return Err(crate::withdrawal_context::reseed_required(seed_id, "missing"));
                    }
                }
            }
            // `claim` moves the record format to the new seeded barrier in this
            // same transaction, before the context can commit.
            put_json(tx, &keys::meta(MANIFEST), &manifest)
        })?;
        // A bound transaction publishes its compatibility barrier at commit, never at this statement.
        // The manifest stays transactional; the handle changes only after the records commit.
        if self.bound.is_none() {
            self.publish_seeded_format()?;
        }
        Ok(())
    }

    /// `importRelation(seedId, relation, rows)`: stores `rows` of `relation` (one of [`plan`])
    /// in one write transaction, under the seed `seed_id`. Refused (`invalid_state`) when another
    /// seed owns the store, or when no seed does and the store is not fresh.
    pub fn import_relation(
        &self,
        seed_id: &str,
        relation: &str,
        rows: Vec<SeedRow>,
    ) -> Result<ImportResult> {
        self.import_rows(seed_id, relation, rows, None)
    }

    /// `seedOwnerOnlyHeld(seedId)`: the primary's owner-only held flag (a catalog comment no row shows) was set when the
    /// seed read it, so this store holds too. `true` when the record was written. Refused (`invalid_state`) when another
    /// seed owns the store, like an import.
    pub fn seed_owner_only_held(&self, seed_id: &str) -> Result<bool> {
        check_seed_id(seed_id)?;
        let wrote = self.write_as(seed_trust(), |tx| {
            let manifest = claim(tx, seed_id)?;
            require_fingerprint_context(&manifest)?;
            put_json(tx, &keys::meta(MANIFEST), &manifest)?;
            crate::owner_only_marks::hold(tx)
        })?;
        if self.bound.is_none() {
            self.publish_seeded_format()?;
        }
        Ok(wrote)
    }

    /// [`Store::import_relation`], storing a digest entry per row when `digests` align with `rows`.
    fn import_rows(
        &self,
        seed_id: &str,
        relation: &str,
        rows: Vec<SeedRow>,
        digests: Option<&[follow::RowDigest]>,
    ) -> Result<ImportResult> {
        let spec = relation_spec(relation)?;
        check_seed_id(seed_id)?;
        let result = self.write_as(seed_trust(), |tx| {
            let mut manifest = claim(tx, seed_id)?;
            require_fingerprint_context(&manifest)?;
            // The primary's flag decides whether the seed holds (`seed_owner_only_held`, called before any row), not a row.
            let held_before = crate::owner_only_marks::held(&*tx)?;
            let mut result = ImportResult::default();
            let mut losses = Losses::default();
            let mut unmapped = BTreeSet::new();
            for (n, row) in rows.iter().enumerate() {
                let row = Row { relation, row };
                note_unmapped(spec, &row, &mut unmapped);
                let outcome = (spec.import)(tx, &row, &mut losses).map_err(|e| {
                    StoreError::new(e.code, format!("{relation} row {n}: {}", e.message))
                })?;
                if let Some(digests) = digests {
                    follow::store_import_entry(tx, relation, &row, &digests[n])?;
                }
                match outcome {
                    Outcome::Imported => result.imported += 1,
                    Outcome::Skipped => result.skipped += 1,
                    Outcome::Dropped(reason) => {
                        result.dropped += 1;
                        losses.add(reason);
                    }
                }
            }
            if !held_before {
                crate::owner_only_marks::drop_seed_row_hold(tx)?;
            }
            let counts = manifest.relations.entry(relation.to_owned()).or_default();
            counts.imported += result.imported;
            counts.skipped += result.skipped;
            counts.dropped += result.dropped;
            put_json(tx, &keys::meta(MANIFEST), &manifest)?;
            result.unmapped_columns = unmapped.into_iter().collect();
            result.losses = losses.0;
            Ok(result)
        })?;
        if self.bound.is_none() {
            self.publish_seeded_format()?;
        }
        Ok(result)
    }
}

fn require_fingerprint_context(manifest: &SeedManifest) -> Result<()> {
    match manifest.fingerprint_context.as_deref() {
        Some(value) => crate::withdrawal_context::SeedFingerprintContext::parse(value).map(|_| ()).map_err(|_| {
            StoreError::new(
                INVALID_STATE,
                format!(
                    "shadow_seed: seed {} must configure a supported fingerprint context before importing rows",
                    manifest.seed_id
                ),
            )
        }),
        None => Err(StoreError::new(
            INVALID_STATE,
            format!(
                "shadow_seed: seed {} must configure a fingerprint context before importing rows",
                manifest.seed_id
            ),
        )),
    }
}

fn check_seed_id(seed_id: &str) -> Result<()> {
    if seed_id.is_empty() || seed_id.contains('\0') {
        return Err(StoreError::new(
            INVALID_ARGUMENT,
            "shadow_seed: the seed id must be non-empty text",
        ));
    }
    Ok(())
}

/// The manifest of `seed_id`: the stored one, or a new one when the store is fresh.
fn claim(tx: &mut dyn KvWrite, seed_id: &str) -> Result<SeedManifest> {
    if let Some(manifest) = get_json::<SeedManifest>(&*tx, &keys::meta(MANIFEST))? {
        if manifest.seed_id != seed_id {
            return Err(StoreError::new(
                INVALID_STATE,
                format!(
                    "shadow_seed: the store holds seed {} and refuses rows of seed {seed_id}; reseed into a new store",
                    manifest.seed_id
                ),
            ));
        }
        // A store the seed of an earlier build left at the native number moves with the first write of this seed that
        // resumes it (a writable open that kept the number, `OpenOptions::keep_seed_format`).
        set_seeded_format(tx)?;
        return Ok(manifest);
    }
    let fresh = [
        keys::meta("format"),
        // Written by the open that made the store, once its scan found no restricted page.
        keys::meta(crate::access_flag::SCAN_DONE),
        // The native-store marker a new store is made with.
        crate::owner_only_marks::native_key(),
        // The keyword index state: a new store starts with the index on.
        keys::keyword_index_state(),
        crate::shared_skill_members::state_key(),
        // The open-time repair of the derivation sweep records' source index leaves its done marker.
        crate::page_body::purge_record::repair_done_key(),
        source_key(crate::sources::DEFAULT_SOURCE),
    ];
    // The config rows a new store's open writes: the schema version, the trust and write-gate marks (migrations v226 and
    // v227 on an empty brain) and the chunk strategy and embedding identity the caller names. The seed's config
    // relation merges over them.
    let opened_config: Vec<Vec<u8>> = [
        "version",
        "trust.backfill_completed_at",
        crate::WRITE_GATE_SCAN_BASELINE_KEY,
        "chunk_strategy",
        "embedding_model",
        "embedding_dimensions",
    ]
    .iter()
    .map(|name| keys::text(keys::CONFIG, &[name]))
    .collect();
    let mut foreign = None;
    scan_prefix(&*tx, &[], false, &mut |key, _| {
        if fresh
            .iter()
            .chain(&opened_config)
            .any(|k| k.as_slice() == key)
        {
            return true;
        }
        foreign = Some(String::from_utf8_lossy(key).into_owned());
        false
    })?;
    if let Some(key) = foreign {
        return Err(StoreError::new(
            INVALID_STATE,
            format!(
                "shadow_seed: the store is not empty (it holds {key:?}); a seed needs a new store"
            ),
        ));
    }
    // This build keeps global marks, the held record and the marks of rows: say so, or the mark state reads closed (owner_only_marks.rs).
    tx.put(
        &keys::meta(crate::owner_only_marks::MIRROR_MARKER),
        crate::owner_only_marks::MIRROR_VERSION,
    )?;
    // A seeded store has its own format number (`format::SEEDED_FORMAT_VERSION`), in the transaction that claims it.
    set_seeded_format(tx)?;
    Ok(SeedManifest {
        seed_id: seed_id.to_owned(),
        fingerprint_context: None,
        started_at_us: crate::env::transaction_clock::transaction_now().unwrap_or_default(),
        relations: BTreeMap::new(),
    })
}

/// Moves a current native or historical seeded record to `format::SEEDED_FORMAT_VERSION`.
/// Historical seeds must have verified fingerprint context. Native upgrades happen first in `Store::open_kv_in`;
/// a current seeded record and a number this build does not recognize are left alone.
pub(super) fn set_seeded_format(tx: &mut dyn KvWrite) -> Result<()> {
    let key = keys::meta("format");
    let Some(mut stored) = get_json::<StoredFormat>(&*tx, &key)? else {
        return Ok(());
    };
    if stored.format_version == format::FORMAT_VERSION
        || (format::is_seeded(stored.format_version)
            && stored.format_version != format::SEEDED_FORMAT_VERSION)
    {
        crate::withdrawal_context::context(&*tx)?;
        stored.format_version = format::SEEDED_FORMAT_VERSION;
        put_json(tx, &key, &stored)?;
    }
    Ok(())
}

/// `set_seeded_format` when the store holds a seed record: the native upgrade calls it in its own transaction.
pub(crate) fn set_seeded_format_if_seeded(tx: &mut dyn KvWrite) -> Result<()> {
    if tx.get(&keys::meta(MANIFEST))?.is_some() {
        set_seeded_format(tx)?;
    }
    Ok(())
}

/// Every writable open of an existing store: a store that holds a seed record but is not at the seeded-store number (the
/// seed of an earlier build wrote it at the native number) is moved to `format::SEEDED_FORMAT_VERSION`, so a build
/// without the owner-only row marks refuses it on open. `stored` is the format record after the native upgrade; the one
/// returned is the record the store holds now. A read-only open writes nothing and returns `stored`: it reads the
/// store as it is, which this build understands at either number. Every seeded store is moved, whatever its mirror
/// marker says: one whose marker is not this build's reads closed and needs a reseed anyway
/// (`owner_only_marks::mirror_gap`), so moving it takes no rollback path a person could use. An open that asks to keep the
/// number (`OpenOptions::keep_seed_format`, the seed resuming a partial store) does not call this: the seed moves the
/// store with its first write.
pub(crate) fn mark_seeded_at_open(
    kv: &dyn crate::kv::Kv,
    stored: StoredFormat,
) -> Result<StoredFormat> {
    if stored.format_version == format::SEEDED_FORMAT_VERSION
        || kv.is_read_only()
        || kv.snapshot()?.get(&keys::meta(MANIFEST))?.is_none()
    {
        return Ok(stored);
    }
    // Exclusive, as `upgrade_format` is: two opens at once run one after the other.
    let mut tx = kv.begin_write_exclusive()?;
    if tx.get(&keys::meta(MANIFEST))?.is_none() {
        return Ok(stored);
    }
    set_seeded_format(&mut *tx)?;
    let now = get_json::<StoredFormat>(&*tx, &keys::meta("format"))?.unwrap_or(stored);
    tx.commit()?;
    Ok(now)
}

/// Serialize each sidecar publication. The precommit FORMAT barrier and postcommit handle alignment
/// are separate phases protected by this lock. `format::write` goes through one temporary file, so two calls writing at once would have
/// one rename consume the other's file and fail during barrier or committed-state publication. The lock is process-wide, so two
/// handles on one directory in this process are covered too; publishing is rare (once per store) and short.
static PUBLISH_FORMAT: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl Store {
    /// Publish only the compatibility barrier before a seed commit, never uncommitted seed data.
    /// A failed commit may leave a conservative barrier; reopening repairs it from committed records.
    pub(crate) fn prepare_seeded_format(&self, read: &dyn KvRead) -> Result<()> {
        if self.info().format_version == format::SEEDED_FORMAT_VERSION {
            return Ok(());
        }
        let stored: Option<StoredFormat> = get_json(read, &keys::meta("format"))?;
        if !stored.is_some_and(|s| s.format_version == format::SEEDED_FORMAT_VERSION) {
            return Ok(());
        }
        if let Some(dir) = &self.dir {
            let _publishing = PUBLISH_FORMAT.lock().unwrap_or_else(|e| e.into_inner());
            let mut barrier = format::read(dir)?.ok_or_else(|| {
                StoreError::new(STORE_IO, "FORMAT is missing; seed commit refused")
            })?;
            if barrier.brain_id != self.brain_id() {
                return Err(StoreError::new(
                    STORE_IO,
                    "FORMAT names a different brain; seed commit refused",
                ));
            }
            barrier.format_version = format::SEEDED_FORMAT_VERSION;
            format::write(dir, &barrier)?;
        }
        Ok(())
    }
    /// After a seed call committed: align `FORMAT` and the open handle with committed records. The format-28
    /// rollback barrier was already durably published before records commit by `prepare_seeded_format`; this
    /// publication does not establish the precommit barrier. The next open repairs an interrupted alignment.
    /// A failure to write `FORMAT`, or a `FORMAT` that is missing, fails the call (`STORE_IO`) and leaves the handle at
    /// the number `FORMAT` holds, so the retry stores nothing again and writes `FORMAT` then (after the next open, for a
    /// missing file).
    /// Calls publish one at a time (`PUBLISH_FORMAT`), and each looks at the handle again once it holds the lock, so
    /// concurrent calls on one store all succeed: the first writes `FORMAT`, the others find the number published.
    /// It reads the committed state, so a call inside a transaction publishes nothing until the transaction commits
    /// (`Store::commit_transaction` calls it).
    pub(crate) fn publish_seeded_format(&self) -> Result<()> {
        if self.info().format_version == format::SEEDED_FORMAT_VERSION {
            return Ok(());
        }
        let _publishing = PUBLISH_FORMAT.lock().unwrap_or_else(|e| e.into_inner());
        if self.info().format_version == format::SEEDED_FORMAT_VERSION {
            return Ok(());
        }
        let stored: Option<StoredFormat> = get_json(&*self.kv.snapshot()?, &keys::meta("format"))?;
        let Some(stored) = stored.filter(|s| format::is_seeded(s.format_version)) else {
            return Ok(());
        };
        if let Some(dir) = &self.dir {
            // A `FORMAT` that is missing (deleted while the store is open) is not rebuilt here: the call fails and the
            // handle stays at the number it had, rather than reporting a number no file holds. The next open writes
            // `FORMAT` from the committed record, and a retry then finds the number published.
            let Some(mut on_disk) = format::read(dir)? else {
                return Err(StoreError::new(
                    STORE_IO,
                    "FORMAT is missing from the brain directory, so the seeded store format could not be published; reopen the store to rebuild it",
                ));
            };
            on_disk.format_version = stored.format_version;
            format::write(dir, &on_disk)?;
        }
        // After the file: the handle reports the number only once `FORMAT` holds it, so a call whose write failed is
        // not mistaken for a published one when it is retried.
        self.set_format_version(stored.format_version);
        Ok(())
    }
}

fn note_unmapped(spec: &Relation, row: &Row, out: &mut BTreeSet<String>) {
    for (col, value) in row.row {
        let Some(value) = value else { continue };
        let default = match spec.columns.iter().find(|(name, _)| name == col) {
            Some((_, Kept | Derived)) => continue,
            Some((_, Unmapped(default))) => *default,
            None => None,
        };
        let is_default = default.is_some_and(|d| {
            d == value || matches!((d, value.as_str()), ("false", "f") | ("true", "t"))
        });
        if !is_default {
            out.insert(col.clone());
        }
    }
}

fn relation_spec(relation: &str) -> Result<&'static Relation> {
    match relations().find(|(name, _)| *name == relation) {
        Some((_, spec)) => Ok(spec),
        None => Err(StoreError::new(
            INVALID_ARGUMENT,
            format!(
                "shadow_seed: unknown relation {relation:?}; one of {}",
                relations()
                    .map(|(name, _)| name)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        )),
    }
}

/// Raises the id counter `name` past `id`. An id whose successor does not fit a counter is `invalid_argument`, and the
/// counter stays as it was.
pub(crate) fn raise_counter(tx: &mut dyn KvWrite, name: &str, id: u64) -> Result<()> {
    let key = keys::meta(name);
    let current = match tx.get(&key)? {
        Some(bytes) => keys::be8(&bytes)
            .ok_or_else(|| StoreError::new(crate::error::STORE_CORRUPT, "bad id counter"))?,
        None => 1,
    };
    if id >= current {
        let next = id.checked_add(1).ok_or_else(|| {
            StoreError::invalid(format!(
                "id {id} is beyond the supported id range of {name}"
            ))
        })?;
        tx.put(&key, &next.to_be_bytes())?;
    }
    Ok(())
}

pub(crate) fn require_source(read: &dyn KvRead, id: &str) -> Result<()> {
    match read_source(read, id)? {
        Some(_) => Ok(()),
        None => Err(StoreError::new(
            crate::error::SOURCE_NOT_FOUND,
            format!("source {id:?} is not seeded; seed sources first"),
        )),
    }
}

pub(crate) fn require_page(read: &dyn KvRead, id: u64) -> Result<PageRecord> {
    read_page_by_id(read, id)?.ok_or_else(|| {
        StoreError::new(
            crate::error::PAGE_NOT_FOUND,
            format!("page {id} is not seeded; seed pages first"),
        )
    })
}

fn duplicate(what: &str) -> StoreError {
    StoreError::new(
        CONSTRAINT_VIOLATION,
        format!("duplicate key value violates unique constraint on {what}"),
    )
}
