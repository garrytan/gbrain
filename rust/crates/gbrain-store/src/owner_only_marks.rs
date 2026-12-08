//! `owner_only_marks` (migration v322, GST-3032): the rows a hard delete leaves owner-only. A page of an owner-only source,
//! and a concept or question synthesized from one, reads as owner-only through live rows (`facts/privacy.rs`). When that
//! page is deleted for good its `concept-provenance` link goes with it, so the concept would read as open; SQL's BEFORE
//! DELETE trigger on `pages` (`gbrain_owner_only_row_deleted`, src/core/access/owner-only-marks.ts) marks the page and every
//! concept or question that names it first, and `gbrain_owner_only_lineage_strict` reads those marks. This is that record.
//!
//! Keys: `M owner_only_mark/<table>/<row id>` -> `1` (`pages`, `facts`, `takes`, `timeline_entries`). Row ids are never
//! reused, so a mark never names another row. `M owner_only_mark/global/<row id>` -> `1` mirrors a `('*', <row id>)` mark
//! (`unguarded`, `row_security`, or a name this build does not know), and `M owner_only_mark/held` -> `1` is the sticky
//! record of the SQL held flag: every point where SQL sets the flag writes it, and nothing removes it (a seed batch drops
//! the holds its own rows wrote: the seed copies the primary's flag from its catalog instead). The trigger's guard (a
//! brain that never held owner-only data stores nothing) is kept: `mark_before_delete` returns before it
//! reads a link when no source is owner-only and no mark exists, and a read that finds neither takes the unmarked path.
//!
//! A page delete marks, as `gbrain_owner_only_mark_derived` does, the page, its takes and timeline rows, every row derived
//! from those through `derivation_inputs` (transitively, `generations/derivation_inputs.rs`), and every concept or question
//! that names the page. A fact, take or timeline row delete marks the same way (`mark_row_before_delete`, SQL's BEFORE
//! DELETE trigger on `facts`, `takes` and `timeline_entries`): a row that is owner-only by its own lineage, or (a take or a
//! timeline row) whose page is, is marked with every row derived from it, before it goes. Every store path that deletes one
//! of those rows calls it (`facts::delete_fact`, `takes::delete_take`, the timeline deletes); the shadow follow does not,
//! as it copies the primary's marks. The seed also copies the marks of facts, takes and timeline entries, read by a
//! function-form non-owner read while the guard is on (`OwnerOnlySources::row_hidden`). The store writes no `unguarded` or
//! `row_security` mark itself: it has no row-level security and no trigger that can be missing. Only the shadow seed carries
//! one, as a global key. Global keys and copied row marks never turn the guard on: the held flag does, and the seed copies
//! the primary's. Nothing here marks on a link delete or a source config
//! change, because SQL has no trigger on `links` and its sources trigger marks only a source that is deleted. The source
//! delete (`sources::archive`) removes each page of the source through `pages::remove_page` first, and the
//! source is still owner-only then, so each page goes through `mark_before_delete`.

use serde::Serialize;

use crate::Result;
use crate::generations::derived_closure;
use crate::keys;
use crate::kv::{KvRead, KvWrite, scan_prefix};
use crate::links::in_links;
use crate::owner_only::OwnerOnlySources;
use crate::pages::{PageRecord, read_page_by_id};

const MARK: &str = "owner_only_mark";

/// The timeline rows of page `page_id`, or of every page when `None`, in key order.
pub(crate) fn timeline_rows(
    read: &dyn KvRead,
    page_id: Option<u64>,
) -> Result<Vec<crate::timeline::TimelineRecord>> {
    let prefix = match page_id {
        Some(id) => keys::timeline_prefix(id),
        None => vec![keys::TIMELINE],
    };
    let mut out = Vec::new();
    let mut bad = None;
    scan_prefix(
        read,
        &prefix,
        false,
        &mut |_, v| match serde_json::from_slice(v) {
            Ok(entry) => {
                out.push(entry);
                true
            }
            Err(e) => {
                bad = Some(crate::error::StoreError::from(e));
                false
            }
        },
    )?;
    bad.map_or(Ok(out), Err)
}

fn mark_key(table: &str, id: &str) -> Vec<u8> {
    keys::meta(&format!("{MARK}/{table}/{id}"))
}

/// Whether the guard is on for what the store holds beyond its sources: the held record is stored, a page is marked (a
/// store an older build wrote may hold page marks without the record), or the store is unmirrored. A global mark and the
/// mark of a fact, take or timeline entry do not count: SQL's open guard (`gbrain_owner_only_lineage()`) reads only an
/// owner-only source and the held flag, and the seed copies the primary's flag, so a mark of a row alone turns nothing on.
/// A seeded store whose mirror marker is not the current one (`mirror_gap`) counts as marked: the seed that wrote it
/// dropped marks and the held record it cannot name. So does a store holding the shadow closure mark ([`CLOSURE`]).
pub(crate) fn any_marked(read: &dyn KvRead) -> Result<bool> {
    if mirror_gap(read)?.is_some() || held(read)? || closure_open(read)? {
        return Ok(true);
    }
    let mut found = false;
    scan_prefix(
        read,
        &keys::meta(&format!("{MARK}/pages/")),
        false,
        &mut |_, _| {
            found = true;
            false
        },
    )?;
    Ok(found)
}

/// `owner_only_marks` holds `('pages', page_id)`.
pub(crate) fn is_marked(read: &dyn KvRead, page_id: u64) -> Result<bool> {
    is_text_marked(read, "pages", &page_id.to_string())
}

/// `owner_only_marks` holds `(table, id)`, the id spelled as text (a `derivation_inputs` input names its row as text).
pub(crate) fn is_text_marked(read: &dyn KvRead, table: &str, id: &str) -> Result<bool> {
    Ok(read.get(&mark_key(table, id))?.is_some())
}

fn row_mark_key(table: &str, id: u64) -> Vec<u8> {
    mark_key(table, &id.to_string())
}

/// `owner_only_marks` holds `(table, row_id)` for a fact, a take or a timeline entry (`M owner_only_mark/<table>/<id>`).
pub(crate) fn is_row_marked(read: &dyn KvRead, table: &str, id: u64) -> Result<bool> {
    Ok(read.get(&row_mark_key(table, id))?.is_some())
}

/// The shadow seed (`seed/privacy.rs`): stores the mark of one row of `table` (`facts`, `takes` or `timeline_entries`, as `owner_only_marks.row_table` names them) as another engine
/// holds it. A copied mark is passive: it never writes the held record, which comes only from the primary's own flag
/// (`Store::seed_owner_only_held`), so following a mark cannot hold a store the primary did not hold. `false` when the
/// row is already marked. The row itself need not exist: a mark outlives a hard delete, and the marks are imported
/// before the rows.
pub(crate) fn seed_row_mark(tx: &mut dyn KvWrite, table: &str, id: u64) -> Result<bool> {
    let key = row_mark_key(table, id);
    if tx.get(&key)?.is_some() {
        return Ok(false);
    }
    tx.put(&key, b"1")?;
    Ok(true)
}

/// The shadow follow (`seed/follow`): removes the mark of one row of `table`, never the held record. `false` when the
/// row is not marked.
pub(crate) fn remove_row_mark(tx: &mut dyn KvWrite, table: &str, id: u64) -> Result<bool> {
    let key = row_mark_key(table, id);
    if tx.get(&key)?.is_none() {
        return Ok(false);
    }
    tx.delete(&key)?;
    Ok(true)
}

/// The row id a removed mark of `pages`, `facts`, `takes` or `timeline_entries` names, read from `owner_only_marks.row_id`.
/// SQL keeps that column as text and matches it against `id::text`, so only the canonical decimal of an id names a row:
/// `'007'` or `'+7'` is a mark of its own that protects no row there. The seed and the follow still store such a mark as
/// the mark of row 7 (it fails closed: the store hides row 7 where SQL shows it), but its removal must not unmark row 7,
/// which `'7'` may still mark. `None` for a spelling other than the canonical one, and for an id past a bigint, which names
/// no database row and which the import drops without keeping a mark (`seed/privacy.rs`).
pub(crate) fn mark_row_id(text: &str) -> Option<u64> {
    let id = text
        .parse::<u64>()
        .ok()
        .filter(|id| *id > 0 && i64::try_from(*id).is_ok())?;
    (id.to_string() == text).then_some(id)
}

const HELD: &str = "owner_only_mark/held";
const GLOBAL: &str = "owner_only_mark/global/";
const ROW_SECURITY: &str = "row_security";

/// The global mark the shadow follower stores (`follower.ts` `closeMarks`) when it cannot tell which rows the primary's
/// marks protect: while it is stored the guard is on and the function form hides every page, fact, take and timeline
/// entry, including a row stored after it. Reads only: delete marks ignore it. The primary never stores this name, so a
/// reconcile pass that reads every mark removes it, and a pass whose reads are limited keeps it.
pub(crate) const CLOSURE: &str = "shadow_closure";

/// The shadow closure mark ([`CLOSURE`]) is stored.
pub(crate) fn closure_open(read: &dyn KvRead) -> Result<bool> {
    Ok(read.get(&global_key(CLOSURE))?.is_some())
}

/// The marker a seed writes (`seed.rs` `claim`) to say which owner-only marks it copied. Version 2 keeps global marks, the
/// held record and the marks of facts, takes and timeline entries. A store seeded by older code holds `1` (global marks and
/// the held record, but it dropped the marks of rows) or nothing (it dropped all of them), so its mark state cannot be
/// trusted open. Not under the mark prefix, so `any_marked` does not see it.
pub(crate) const MIRROR_MARKER: &str = "owner_only_mirror";

/// The marker value a seed of this build writes.
pub(crate) const MIRROR_VERSION: &[u8] = b"2";

/// [`MIRROR_VERSION`] as text, for a message.
pub(crate) const MIRROR_VERSION_TEXT: &str = "2";

/// A seeded store whose mirror marker is not this build's: the marker it holds (`absent` when there is none), `None` for
/// a store that is current or that no seed made. Such a store reads closed and held, and every owner-only guard stays
/// on, until a reseed; a function-form read of it refuses (`shadow_reseed_required`).
pub(crate) fn mirror_gap(read: &dyn KvRead) -> Result<Option<String>> {
    if read.get(&keys::meta(crate::seed::MANIFEST))?.is_none() {
        return Ok(None);
    }
    Ok(match read.get(&keys::meta(MIRROR_MARKER))? {
        None => Some("absent".to_owned()),
        Some(v) if v == MIRROR_VERSION => None,
        Some(v) => Some(format!("{:?}", String::from_utf8_lossy(&v))),
    })
}

/// The marker value this build's open writes over [`MIRROR_VERSION`] on a store a follow of v0.60.789.0 or older changed
/// after this build seeded it ([`check_mirror_at_open`]). Those builds trust any marker and never rewrite it, so the `2`
/// survives their follow while the marks of rows it dropped do not. Any value but `2` is a [`mirror_gap`]: the store
/// reads closed and held and a function-form read refuses with `shadow_reseed_required` until a reseed. Never removed.
pub(crate) const MIRROR_DROPPED: &[u8] = b"2-dropped-by-older-build";

/// A store this build seeded (its marker reads `2`) on which an older build's follow dropped the mark of a row
/// (`seed::row_mark_dropped`).
fn mirror_dropped(read: &dyn KvRead) -> Result<bool> {
    if read.get(&keys::meta(crate::seed::MANIFEST))?.is_none()
        || read.get(&keys::meta(MIRROR_MARKER))?.as_deref() != Some(MIRROR_VERSION)
    {
        return Ok(false);
    }
    crate::seed::row_mark_dropped(read)
}

/// Every open of an existing store: a store an older build followed after this build seeded it ([`mirror_dropped`])
/// gets [`MIRROR_DROPPED`] as its marker, so it refuses as a store an older seed wrote does. A writable open records it
/// (exclusive, as [`mark_native_at_open`]), and the next open finds the marker instead of scanning again. A read-only
/// open writes nothing and returns `true`: this handle must read the marker as [`MIRROR_DROPPED`]
/// ([`DroppedMirrorRead`], applied by `Store::read`). The cost is one scan of the marks' digest entries per open of a
/// seeded store whose marker reads `2`. What it cannot see: an older build's follow that dropped no mark (it changed
/// nothing this build reads differently), and one that only failed to remove a mark (the store hides more, never less).
pub(crate) fn check_mirror_at_open(kv: &dyn crate::kv::Kv) -> Result<bool> {
    let snapshot = kv.snapshot()?;
    if !mirror_dropped(&*snapshot)? {
        return Ok(false);
    }
    if kv.is_read_only() {
        return Ok(true);
    }
    drop(snapshot);
    let mut tx = kv.begin_write_exclusive()?;
    if mirror_dropped(&*tx)? {
        tx.put(&keys::meta(MIRROR_MARKER), MIRROR_DROPPED)?;
        tx.commit()?;
    }
    Ok(false)
}

/// A store read handle on which the mirror marker reads as [`MIRROR_DROPPED`]: every read of a store whose read-only
/// open found an older build's follow and could not record it (`Store::mirror_dropped_assumed`).
pub(crate) struct DroppedMirrorRead {
    inner: Box<dyn KvRead>,
    marker: Vec<u8>,
}

impl DroppedMirrorRead {
    pub(crate) fn wrap(inner: Box<dyn KvRead>) -> Box<dyn KvRead> {
        Box::new(DroppedMirrorRead {
            inner,
            marker: keys::meta(MIRROR_MARKER),
        })
    }
}

impl KvRead for DroppedMirrorRead {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        if key == self.marker.as_slice() {
            return Ok(Some(MIRROR_DROPPED.to_vec()));
        }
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

/// A seeded store whose mirror marker is not this build's ([`mirror_gap`]).
pub(crate) fn unmirrored(read: &dyn KvRead) -> Result<bool> {
    Ok(mirror_gap(read)?.is_some())
}

fn global_key(row_id: &str) -> Vec<u8> {
    keys::meta(&format!("{GLOBAL}{row_id}"))
}

/// `(other, row_security)`: a global mark other than `row_security` is stored, and the `row_security` mark is. A point
/// lookup and a scan that stops at the first other name, so a large set of global marks costs a read no more.
pub(crate) fn global_marks(read: &dyn KvRead) -> Result<(bool, bool)> {
    let row_security_key = global_key(ROW_SECURITY);
    let row_security = read.get(&row_security_key)?.is_some();
    let mut other = false;
    scan_prefix(read, &keys::meta(GLOBAL), false, &mut |key, _| {
        other = key != row_security_key.as_slice();
        !other
    })?;
    Ok((other, row_security))
}

/// `gbrain_owner_only_read_mode()` (v328) reads lineage `closed` while any `('*', row_id)` mark exists: every concept and
/// question then reads as owner-only. A seeded store without the mirror stamp cannot know, so it reads closed too.
pub(crate) fn lineage_closed(read: &dyn KvRead) -> Result<bool> {
    let (other, row_security) = global_marks(read)?;
    Ok(other || row_security || unmirrored(read)?)
}

/// Records that the brain held owner-only data, the way `gbrain_owner_only_hold()` sets the SQL flag. Nothing removes it.
/// `true` when this call wrote it. Under the mark prefix, so `any_marked` (and the guard) turn on with it.
pub(crate) fn hold(tx: &mut dyn KvWrite) -> Result<bool> {
    let key = keys::meta(HELD);
    if tx.get(&key)?.is_some() {
        return Ok(false);
    }
    tx.put(&key, b"1")?;
    Ok(true)
}

/// The native-store marker, `M owner_only_native`: this build made the store or opened it for writing. Outside the
/// mark prefix, so it never turns the guard on by itself. The released builds before it stored an owner-only source
/// without the held record (their source writers did not hold, where the Postgres sources trigger holds on every
/// owner-only insert or update), so a store without the marker counts as one of theirs: see [`mark_native_at_open`].
///
/// The value is a version. v0.60.789.0 wrote `1` on every store it opened, including one whose owner-only source was
/// already open, so a `1` proves nothing about the hold and is checked again; this build writes
/// [`NATIVE_VERSION`], `2`, once that check has run (or when it made the store).
const NATIVE: &str = "owner_only_native";

/// The marker value of a store that has had the older-store check ([`mark_native_at_open`]).
pub(crate) const NATIVE_VERSION: &[u8] = b"2";

/// The key of the native-store marker.
pub(crate) fn native_key() -> Vec<u8> {
    keys::meta(NATIVE)
}

/// Whether a stored marker value is this build's or a later one: only `1` (v0.60.789.0) and no marker need the check. A
/// value that is not a number counts as old, so the check runs and the marker is rewritten.
fn native_current(value: Option<Vec<u8>>) -> bool {
    value
        .and_then(|v| String::from_utf8(v).ok())
        .and_then(|v| v.parse::<u32>().ok())
        .is_some_and(|v| v >= 2)
}

/// Every open of this build (`Store::open_kv_in` on an existing store; a new store gets the marker in the transaction that
/// makes it): a store whose native-store marker is absent or `1` is held when any source is owner-only, or when it already
/// holds a page or a fact and no seed made it ([`older_native_data`]). Both are the hold an older build skipped: its
/// source writers did not hold, and it kept pages and facts with no way to say which ones an owner-only source once held.
/// v0.60.789.0 is one of those builds: it wrote `1` over a formerly owner-only source that was open already, so `1` runs
/// the same check as no marker. A writable open records the hold and the marker `2` in one transaction. It fails closed: a
/// store an older build seeded from a primary that never held for its owner-only source, or one that never held
/// owner-only data at all, is held too, which hides more and shows nothing. What it cannot see: an older build's
/// owner-only write to a store that already has marker `2`.
///
/// A read-only open writes nothing, so the hold it cannot record is returned instead: `true` means this handle must read
/// the store as held ([`AssumedHeldRead`], applied by `Store::read`), and the next writable open records it. A store this
/// build made, or already opened for writing, answers `false`.
pub(crate) fn mark_native_at_open(kv: &dyn crate::kv::Kv) -> Result<bool> {
    let key = native_key();
    let snapshot = kv.snapshot()?;
    if native_current(snapshot.get(&key)?) {
        return Ok(false);
    }
    if kv.is_read_only() {
        return native_hold_needed(&*snapshot);
    }
    drop(snapshot);
    // Exclusive, as `upgrade_format` is: two opens at once then run one after the other, and the second sees the marker
    // instead of losing a write conflict on it.
    let mut tx = kv.begin_write_exclusive()?;
    // Another handle may have marked the store between the read and this write.
    if native_current(tx.get(&key)?) {
        return Ok(false);
    }
    if native_hold_needed(&*tx)? {
        hold(&mut *tx)?;
    }
    tx.put(&key, NATIVE_VERSION)?;
    tx.commit()?;
    Ok(false)
}

/// What [`mark_native_at_open`] and [`check_mirror_at_open`] read of `read` before they write, read without a write: an
/// open that keeps the format number makes every refusal before its first write (`Store::open_kv_with`), so a record
/// either of them cannot read refuses the open before the other writes.
pub(crate) fn judge_at_open(read: &dyn KvRead) -> Result<()> {
    if !native_current(read.get(&native_key())?) {
        native_hold_needed(read)?;
    }
    mirror_dropped(read)?;
    Ok(())
}

/// What an older native build's store holds that this build holds the brain for: an owner-only source, or pages and facts
/// that no seed wrote ([`older_native_data`]).
fn native_hold_needed(read: &dyn KvRead) -> Result<bool> {
    Ok(crate::owner_only::any_owner_only(read)? || older_native_data(read)?)
}

/// A store no seed made (`seed::MANIFEST` absent) that already holds a page or a fact. A seeded store is judged by its
/// mirror marker instead ([`mirror_gap`]).
fn older_native_data(read: &dyn KvRead) -> Result<bool> {
    if read.get(&keys::meta(crate::seed::MANIFEST))?.is_some() {
        return Ok(false);
    }
    let mut found = false;
    for prefix in [&[keys::PAGE][..], &[keys::FACT, crate::facts::ROW][..]] {
        scan_prefix(read, prefix, false, &mut |_, _| {
            found = true;
            false
        })?;
        if found {
            break;
        }
    }
    Ok(found)
}

/// A store read handle on which the held record reads as stored, whatever the record file holds: every read of a store
/// whose read-only open could not record the hold (`Store::held_assumed`) goes through one (`Store::read`), so the guard
/// every owner-only read takes (`any_marked`) fails closed. Only the point read of the record is answered; no read scans
/// the mark prefix for it.
pub(crate) struct AssumedHeldRead {
    inner: Box<dyn KvRead>,
    held: Vec<u8>,
}

impl AssumedHeldRead {
    pub(crate) fn wrap(inner: Box<dyn KvRead>) -> Box<dyn KvRead> {
        Box::new(AssumedHeldRead {
            inner,
            held: keys::meta(HELD),
        })
    }
}

impl KvRead for AssumedHeldRead {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        if key == self.held.as_slice() {
            return Ok(Some(b"1".to_vec()));
        }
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

/// Whether the held record is stored.
pub(crate) fn held(read: &dyn KvRead) -> Result<bool> {
    Ok(read.get(&keys::meta(HELD))?.is_some())
}

/// The shadow seed (`seed.rs`) and the reconcile's interval rewrite (`seed/follow.rs` `replace_interval`): removes a held
/// record the rows of one seed batch or one interval wrote, given the store did not hold when it began. The seed copies the primary's flag from its catalog before any row (`Store::seed_owner_only_held`), and
/// that flag alone says whether the primary held: a restore with triggers off can leave an owner-only source or a mark the
/// primary never held for. This is the one removal, and it only undoes a write of the same transaction.
pub(crate) fn drop_seed_row_hold(tx: &mut dyn KvWrite) -> Result<()> {
    tx.delete(&keys::meta(HELD))
}

/// The shadow seed (`seed/privacy.rs`): stores the `('*', row_id)` mark as another engine holds it, passively (see
/// [`seed_row_mark`]). `false` when the mark is already stored.
pub(crate) fn seed_global_mark(tx: &mut dyn KvWrite, row_id: &str) -> Result<bool> {
    let key = global_key(row_id);
    if tx.get(&key)?.is_some() {
        return Ok(false);
    }
    tx.put(&key, b"1")?;
    Ok(true)
}

/// The shadow follow (`seed/follow`): removes the global mark `row_id`, never the held record. `false` when it is not stored.
pub(crate) fn remove_global_mark(tx: &mut dyn KvWrite, row_id: &str) -> Result<bool> {
    let key = global_key(row_id);
    if tx.get(&key)?.is_none() {
        return Ok(false);
    }
    tx.delete(&key)?;
    Ok(true)
}

/// The shadow seed (`seed.rs`): stores the mark of page `page_id` as another engine holds it, passively (see
/// [`seed_row_mark`]). `false` when the page is already marked. The page itself need not exist: a mark is left by a
/// page's hard delete.
pub(crate) fn seed_mark(tx: &mut dyn KvWrite, page_id: u64) -> Result<bool> {
    let key = row_mark_key("pages", page_id);
    if tx.get(&key)?.is_some() {
        return Ok(false);
    }
    tx.put(&key, b"1")?;
    Ok(true)
}

/// Marks what the delete of `page` would leave unmarked, before it goes (`gbrain_owner_only_row_deleted`): when the page is
/// owner-only by its own lineage, the page itself and every concept or question with a `concept-provenance`
/// `synthesized_from` link to it (`gbrain_owner_only_mark_derived`). Call it before the page's links are deleted.
pub(crate) fn mark_before_delete(tx: &mut dyn KvWrite, page: &PageRecord) -> Result<()> {
    let sources = OwnerOnlySources::read(&*tx)?;
    if !sources.guarded() || !sources.lineage_strict(&*tx, page)? {
        return Ok(());
    }
    // `seed`: the page, its takes and its timeline rows; `down`: what the edges derive from them; `concepts`.
    let mut seed = vec![("pages".to_string(), page.id.to_string())];
    for take in crate::takes::page_takes(&*tx, page.id)? {
        seed.push(("takes".to_string(), take.id.to_string()));
    }
    for entry in timeline_rows(&*tx, Some(page.id))? {
        seed.push(("timeline_entries".to_string(), entry.id.to_string()));
    }
    let mut doomed = seed.clone();
    doomed.extend(derived_closure(&*tx, &seed)?);
    for link in in_links(&*tx, page.id)? {
        if link.link_source.as_deref() == Some("concept-provenance")
            && link.link_type == "synthesized_from"
            && let Some(from) = read_page_by_id(&*tx, link.from_page_id)?
            && matches!(from.page_type.as_str(), "concept" | "question")
        {
            doomed.push(("pages".to_string(), from.id.to_string()));
        }
    }
    hold(tx)?;
    for (table, id) in doomed {
        tx.put(&mark_key(&table, &id), b"1")?;
    }
    Ok(())
}

/// Marks what the delete of one fact, take or timeline row (`table`, `id`) would leave unmarked, before it goes
/// (`gbrain_owner_only_row_deleted` on `facts`, `takes` and `timeline_entries`): when the brain holds owner-only data and
/// the row is owner-only by its own lineage (a fact also by its source), or a take or timeline row's page (`page_id`) is,
/// the row and every row derived from it through `derivation_inputs` (`gbrain_owner_only_mark_derived(table, [id])`).
pub(crate) fn mark_row_before_delete(
    tx: &mut dyn KvWrite,
    table: &str,
    id: u64,
    source_id: Option<&str>,
    page_id: Option<u64>,
) -> Result<()> {
    let sources = OwnerOnlySources::read(&*tx)?;
    if !sources.guarded() {
        return Ok(());
    }
    let mut owner_only = sources.row_lineage(&*tx, table, id, source_id)?;
    if !owner_only
        && table != "facts"
        && let Some(page_id) = page_id
        && let Some(page) = read_page_by_id(&*tx, page_id)?
    {
        owner_only = sources.lineage_strict(&*tx, &page)?;
    }
    if !owner_only {
        return Ok(());
    }
    let seed = vec![(table.to_string(), id.to_string())];
    let mut doomed = seed.clone();
    doomed.extend(derived_closure(&*tx, &seed)?);
    hold(tx)?;
    for (table, id) in doomed {
        tx.put(&mark_key(&table, &id), b"1")?;
    }
    Ok(())
}

/// One database login that reads owner-only lineage closed (`OwnerOnlyTriggerState.closedLogins`): its quoted name, the
/// quoted policy name doctor prints and the lineage tables it cannot read in full.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ClosedLogin {
    pub login: String,
    pub policy: String,
    pub tables: Vec<String>,
}

/// The store side of `ownerOnlyMarkTriggers` (`readState` in `src/core/engine-sql/owner-only-marks.ts`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerOnlyMarkState {
    /// A global mark other than `row_security` is stored (`('*', 'unguarded')`, or a name this build does not know): the
    /// store mirrors the primary's `('*', row_id)` marks (`seed_global_mark`). SQL's `readState.closed` reads only
    /// `unguarded`; this also counts an unknown global mark, as `gbrain_owner_only_read_mode()` (v328) closes lineage reads
    /// on any `'*'` mark, so it can only refuse more. The store writes none itself: it marks in code on every delete
    /// path, so no trigger can be missing. A store seeded before the mirror existed reports `true`, as it cannot know.
    pub closed: bool,
    /// The `('*', 'row_security')` mark is stored. SQL writes it when a role whose reads row-level security limits deletes
    /// a row; the store has no row-level security, so it never writes it itself and only the shadow seed carries one.
    pub row_security: bool,
    /// `gbrain_owner_only_held()`: the brain holds an owner-only source or a mark, or held one (the sticky record). A store
    /// seeded before the mirror existed reports `true`.
    pub held: bool,
    /// The seed that wrote this store did not copy the owner-only marks ([`mirror_gap`]): the mirror marker it holds, or
    /// `absent`. `None` for a store this build seeded or one no seed made. While it is set, `closed` and `held` are true
    /// because the store cannot know, not because of a mark, and a non-owner read in the function form refuses with
    /// `shadow_reseed_required`, so a caller that reads this state first can give that refusal instead of its own.
    pub mirror_gap: Option<String>,
    /// `CLOSED_LOGINS_SQL` on a held brain: the logins that read `sources` but not every row of a lineage table. The
    /// store has no database logins and no row-level security: its one caller, the process that opened it, reads every
    /// row, so the list is empty on every brain.
    pub closed_logins: Vec<ClosedLogin>,
}

impl crate::Store {
    /// `ownerOnlyMarkTriggers()` (the store side): what the SQL member reads from `owner_only_marks` and the catalog.
    pub fn owner_only_mark_state(&self) -> Result<OwnerOnlyMarkState> {
        let read = self.read()?;
        // A seeded store without the stamp dropped marks the store cannot name: closed and held, until a reseed.
        let (other, row_security) = global_marks(&*read)?;
        Ok(OwnerOnlyMarkState {
            closed: unmirrored(&*read)? || other,
            row_security,
            // `any_marked` counts an unmirrored store, so the guard every read takes holds it too.
            held: OwnerOnlySources::read(&*read)?.guarded(),
            mirror_gap: mirror_gap(&*read)?,
            closed_logins: Vec::new(),
        })
    }
}

/// The shadow follow (`seed/follow.rs`): removes the mark of page `page_id`. `false` when the page
/// is not marked.
pub(crate) fn remove_mark(tx: &mut dyn KvWrite, page_id: u64) -> Result<bool> {
    let key = mark_key("pages", &page_id.to_string());
    if tx.get(&key)?.is_none() {
        return Ok(false);
    }
    tx.delete(&key)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::links::AddLinkOptions;
    use crate::pages::{PageInput, PutPageOptions, read_page};
    use crate::sources::SourceInput;
    use serde_json::{Value, json};

    fn put(store: &crate::Store, source: &str, slug: &str, page_type: &str, frontmatter: Value) {
        let input: PageInput = serde_json::from_value(json!({
            "type": page_type, "title": slug, "compiled_truth": "heron", "timeline": "",
            "frontmatter": frontmatter,
        }))
        .unwrap();
        let options = PutPageOptions {
            source_id: Some(source.into()),
            ..Default::default()
        };
        store.put_page(slug, &input, &options).unwrap();
    }

    fn link(store: &crate::Store, from: &str, to: &str, to_source: &str) {
        let options = AddLinkOptions {
            link_type: Some("synthesized_from".into()),
            link_source: Some("concept-provenance".into()),
            to_source_id: Some(to_source.into()),
            ..Default::default()
        };
        store.add_link(from, to, &options).unwrap();
    }

    /// A page mark is stored (the held record, which a source made owner-only writes, is not one).
    fn has_page_mark(store: &crate::Store) -> bool {
        let mut found = false;
        scan_prefix(
            &*store.read().unwrap(),
            &keys::meta(&format!("{MARK}/pages/")),
            false,
            &mut |_, _| {
                found = true;
                false
            },
        )
        .unwrap();
        found
    }

    fn marked(store: &crate::Store, source: &str, slug: &str) -> bool {
        let read = store.read().unwrap();
        let page = read_page(&*read, source, slug).unwrap().unwrap();
        is_marked(&*read, page.id).unwrap()
    }

    /// A native store an older build wrote: its owner-only source was stored without the held record (the released
    /// builds' source writers did not hold), and the store has no native-store marker. The writes are made directly, as
    /// such a build made them.
    fn older_build_store(owner_only: bool) -> std::sync::Arc<dyn crate::kv::Kv> {
        older_build_store_on(crate::test_support::mem_kv(), owner_only)
    }

    fn older_build_store_on(
        kv: std::sync::Arc<dyn crate::kv::Kv>,
        owner_only: bool,
    ) -> std::sync::Arc<dyn crate::kv::Kv> {
        let store = crate::Store::open_kv(
            kv.clone(),
            std::sync::Arc::new(crate::env::SystemEnv),
            crate::OpenOptions::default(),
        )
        .unwrap();
        store
            .write(|tx| {
                let mut record =
                    crate::sources::read_source(&*tx, crate::sources::DEFAULT_SOURCE)?.unwrap();
                record.id = "vault".to_owned();
                record.name = Some("Vault".to_owned());
                record.config =
                    serde_json::from_value(json!({ "owner_only": owner_only })).unwrap();
                crate::put_json(tx, &crate::sources::source_key("vault"), &record)?;
                tx.delete(&native_key())?;
                Ok(())
            })
            .unwrap();
        assert!(!held(&*store.read().unwrap()).unwrap());
        drop(store);
        kv
    }

    fn reopen(kv: &std::sync::Arc<dyn crate::kv::Kv>) -> crate::Store {
        crate::Store::open_kv(
            kv.clone(),
            std::sync::Arc::new(crate::env::SystemEnv),
            crate::OpenOptions::default(),
        )
        .unwrap()
    }

    /// A store with no native-store marker counts as an older build's: this build's open holds it when a source is
    /// owner-only, as the Postgres sources trigger held when that source was written, so turning the source open later
    /// keeps the brain held. A store with no owner-only source is not held, and a store this build made carries the
    /// marker, so its owner-only sources are held only by this build's own writers.
    #[test]
    fn an_older_build_store_with_an_owner_only_source_is_held_when_this_build_opens_it() {
        let open: serde_json::Map<String, Value> =
            serde_json::from_value(json!({ "owner_only": false })).unwrap();
        let kv = older_build_store(true);
        let store = reopen(&kv);
        assert!(store.update_source_config("vault", &open).unwrap());
        assert!(
            store.owner_only_mark_state().unwrap().held,
            "an older build's owner-only source lost its hold once it turned open"
        );
        assert!(held(&*store.read().unwrap()).unwrap());
        drop(store);

        let kv = older_build_store(false);
        let store = reopen(&kv);
        assert!(
            !store.owner_only_mark_state().unwrap().held,
            "an older build's open store was held"
        );
        assert!(store.read().unwrap().get(&native_key()).unwrap().is_some());
        drop(store);

        // This build's store: the marker is written when it is made, so a reopen holds nothing by itself.
        let kv = crate::test_support::mem_kv();
        let store = reopen(&kv);
        assert!(store.read().unwrap().get(&native_key()).unwrap().is_some());
        drop(store);
        let store = reopen(&kv);
        assert!(
            !store.owner_only_mark_state().unwrap().held,
            "a new store was held"
        );
    }

    /// Two writable opens of one older-build store at the same time, on the concurrent-writer engine: both read the
    /// store before either marks it. Both opens succeed, the marker is written by one commit only, and the store is held.
    /// An exclusive write held open here keeps every commit waiting until both opens have read the store.
    #[test]
    fn two_writable_opens_of_an_older_build_store_both_succeed_and_mark_it_once() {
        let occ = std::sync::Arc::new(crate::test_support::occ_kv());
        let kv: std::sync::Arc<dyn crate::kv::Kv> = occ.clone();
        let kv = older_build_store_on(kv, true);
        let stats = occ.stats();
        let before = stats.snapshot();
        let gate = kv.begin_write_exclusive().unwrap();
        let opens: Vec<_> = (0..2)
            .map(|_| {
                let kv = kv.clone();
                std::thread::spawn(move || {
                    crate::Store::open_kv(
                        kv,
                        std::sync::Arc::new(crate::env::SystemEnv),
                        crate::OpenOptions::default(),
                    )
                    .map(drop)
                })
            })
            .collect();
        std::thread::sleep(std::time::Duration::from_millis(300));
        drop(gate);
        for open in opens {
            open.join()
                .unwrap()
                .expect("a concurrent writable open failed");
        }
        let after = stats.snapshot();
        assert_eq!(after.conflicts, before.conflicts, "the opens conflicted");
        assert_eq!(
            after.commits - before.commits,
            1,
            "the marker was not written once"
        );
        let store = reopen(&kv);
        assert!(store.read().unwrap().get(&native_key()).unwrap().is_some());
        assert!(held(&*store.read().unwrap()).unwrap());
    }

    /// The mark state: not held on a fresh store, held once a source is owner-only; never closed, no logins.
    #[test]
    fn mark_state_is_held_once_a_source_is_owner_only() {
        let store = crate::test_support::store();
        let state = |held| OwnerOnlyMarkState {
            closed: false,
            row_security: false,
            held,
            mirror_gap: None,
            closed_logins: Vec::new(),
        };
        assert_eq!(store.owner_only_mark_state().unwrap(), state(false));
        let source: SourceInput =
            serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))
                .unwrap();
        store.upsert_source(&source).unwrap();
        assert_eq!(store.owner_only_mark_state().unwrap(), state(true));
        // The SQL flag is sticky: the source made open does not clear it.
        let open: SourceInput =
            serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": false } }))
                .unwrap();
        store.upsert_source(&open).unwrap();
        assert_eq!(store.owner_only_mark_state().unwrap(), state(true));
    }

    /// A config patch that turns an owner-only source open leaves the brain held, as the SQL sources trigger does.
    #[test]
    fn a_config_patch_that_opens_an_owner_only_source_keeps_the_brain_held() {
        let store = crate::test_support::store();
        let source: SourceInput =
            serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))
                .unwrap();
        store.upsert_source(&source).unwrap();
        let patch = json!({ "owner_only": false });
        store
            .update_source_config("vault", patch.as_object().unwrap())
            .unwrap();
        assert!(store.owner_only_mark_state().unwrap().held);
    }

    /// A whole-config replacement that turns an owner-only source open leaves the brain held, as the SQL sources trigger does.
    #[test]
    fn whole_config_replacement_preserves_owner_only_history() {
        let store = crate::test_support::store();
        let source: SourceInput = serde_json::from_value(json!({ "id": "example" })).unwrap();
        store.upsert_source(&source).unwrap();
        let owner_only = json!({ "owner_only": true });
        assert!(
            store
                .replace_source_config("example", owner_only.as_object().unwrap())
                .unwrap()
        );
        assert!(
            store
                .replace_source_config("example", &serde_json::Map::new())
                .unwrap()
        );
        assert!(store.owner_only_mark_state().unwrap().held);
    }

    /// Deleting an owner-only source holds even when it has no page to mark, as the SQL source-delete trigger does: here a
    /// restore left the source without the held record.
    #[test]
    fn deleting_an_empty_owner_only_source_holds() {
        let store = crate::test_support::store();
        let source: SourceInput =
            serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))
                .unwrap();
        store.upsert_source(&source).unwrap();
        store.write(drop_seed_row_hold).unwrap();
        assert!(!held(&*store.read().unwrap()).unwrap());
        assert!(store.delete_source_record("vault", false).unwrap());
        assert!(store.owner_only_mark_state().unwrap().held);
    }

    /// A global mark reads lineage closed (`gbrain_owner_only_read_mode()`): every concept and question is owner-only under
    /// the function form, as SQL hides it, while an ordinary page still is not. The mark removed opens the concept again.
    #[test]
    fn a_global_mark_hides_every_concept_under_the_function_form() {
        let store = crate::test_support::store();
        put(&store, "default", "notes/open", "note", json!({}));
        put(&store, "default", "concepts/open", "concept", json!({}));
        let hidden = |slug: &str| {
            let read = store.read().unwrap();
            let page = read_page(&*read, "default", slug).unwrap().unwrap();
            OwnerOnlySources::read(&*read)
                .unwrap()
                .page_hidden(&*read, &page, crate::owner_only::OwnerOnlyForm::Fn)
                .unwrap()
        };
        assert!(!hidden("concepts/open"));
        // A copied mark is passive, so the held record (the primary's flag) is what turns the guard on.
        store.write(hold).unwrap();
        for name in ["unguarded", "row_security", "a-later-name"] {
            store.write(|tx| seed_global_mark(tx, name)).unwrap();
            assert!(hidden("concepts/open"), "{name}");
            assert!(!hidden("notes/open"), "{name}");
            store.write(|tx| remove_global_mark(tx, name)).unwrap();
            assert!(!hidden("concepts/open"), "{name}");
        }
    }

    /// The shadow follower's closure mark (`* shadow_closure`) hides every page and every fact, take and timeline entry
    /// under the function form, including a row stored after the mark and a row no mark names, and turns the guard on by
    /// itself. It closes reads only: a delete while it is stored writes no permanent mark. Removing it opens the rows again.
    #[test]
    fn the_shadow_closure_hides_every_row_until_it_is_removed() {
        let store = crate::test_support::store();
        let fn_form = crate::owner_only::OwnerOnlyForm::Fn;
        let hidden = |slug: &str| {
            let read = store.read().unwrap();
            let page = read_page(&*read, "default", slug).unwrap().unwrap();
            OwnerOnlySources::read(&*read)
                .unwrap()
                .page_hidden(&*read, &page, fn_form)
                .unwrap()
        };
        let row = |table: &str, id: u64| {
            crate::owner_only::row_owner_only(&*store.read().unwrap(), fn_form, table, id).unwrap()
        };
        put(&store, "default", "notes/before", "note", json!({}));
        store
            .write(|tx| seed_global_mark(tx, "shadow_closure"))
            .unwrap();
        put(&store, "default", "notes/after", "note", json!({}));
        assert!(hidden("notes/before") && hidden("notes/after"));
        for table in ["facts", "takes", "timeline_entries"] {
            assert!(row(table, 7), "{table}");
        }
        assert!(
            OwnerOnlySources::read(&*store.read().unwrap())
                .unwrap()
                .guarded()
        );
        store.delete_page("notes/before", None).unwrap();
        assert!(!has_page_mark(&store));
        store
            .write(|tx| remove_global_mark(tx, "shadow_closure"))
            .unwrap();
        assert!(!hidden("notes/after"));
        for table in ["facts", "takes", "timeline_entries"] {
            assert!(!row(table, 7), "{table}");
        }
    }

    /// A global mark closes lineage for reads only. SQL decides delete marks with `gbrain_owner_only_lineage_strict`, which
    /// ignores it, so deleting an open concept while a global mark is stored marks neither it nor its dependants, and the
    /// dependant reads open again once the global mark goes.
    #[test]
    fn global_read_closure_does_not_create_permanent_delete_marks() {
        let store = crate::test_support::store();
        put(&store, "default", "concepts/input", "concept", json!({}));
        put(
            &store,
            "default",
            "concepts/output",
            "concept",
            json!({ "synthesized_by": "dream" }),
        );
        link(&store, "concepts/output", "concepts/input", "default");
        store.write(|tx| seed_global_mark(tx, "unguarded")).unwrap();
        store.delete_page("concepts/input", None).unwrap();
        assert!(!has_page_mark(&store));
        store
            .write(|tx| remove_global_mark(tx, "unguarded"))
            .unwrap();
        assert!(!marked(&store, "default", "concepts/output"));
        let read = store.read().unwrap();
        let page = read_page(&*read, "default", "concepts/output")
            .unwrap()
            .unwrap();
        assert!(
            !OwnerOnlySources::read(&*read)
                .unwrap()
                .page_hidden(&*read, &page, crate::owner_only::OwnerOnlyForm::Fn)
                .unwrap()
        );
    }

    /// A hard delete of an owner-only page marks the page and the concepts that name it, and only those; a brain that holds
    /// no owner-only source stores no mark at all.
    #[test]
    fn deleting_an_owner_only_page_marks_the_concepts_derived_from_it() {
        let store = crate::test_support::store();
        let derived = json!({ "synthesized_by": "dream", "visibility": "world" });
        put(&store, "default", "notes/open", "note", json!({}));
        put(
            &store,
            "default",
            "concepts/from-open",
            "concept",
            derived.clone(),
        );
        link(&store, "concepts/from-open", "notes/open", "default");
        // No owner-only source yet: deleting stores nothing and the guard stays off.
        store.delete_page("notes/open", None).unwrap();
        assert!(!any_marked(&*store.read().unwrap()).unwrap());

        let source: SourceInput =
            serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))
                .unwrap();
        store.upsert_source(&source).unwrap();
        put(&store, "vault", "notes/vault", "note", json!({}));
        put(&store, "default", "notes/open2", "note", json!({}));
        put(
            &store,
            "default",
            "concepts/from-vault",
            "concept",
            derived.clone(),
        );
        put(&store, "default", "concepts/from-open2", "concept", derived);
        link(&store, "concepts/from-vault", "notes/vault", "vault");
        link(&store, "concepts/from-open2", "notes/open2", "default");

        store.delete_page("notes/open2", None).unwrap();
        assert!(!has_page_mark(&store));
        store.delete_page("notes/vault", Some("vault")).unwrap();
        assert!(has_page_mark(&store));
        assert!(marked(&store, "default", "concepts/from-vault"));
        assert!(!marked(&store, "default", "concepts/from-open2"));
        // The marked concept deleted in turn marks what names it (a concept built on a concept).
        put(
            &store,
            "default",
            "concepts/on-concept",
            "concept",
            json!({ "synthesized_by": "dream" }),
        );
        link(
            &store,
            "concepts/on-concept",
            "concepts/from-vault",
            "default",
        );
        store.delete_page("concepts/from-vault", None).unwrap();
        assert!(marked(&store, "default", "concepts/on-concept"));
    }
    /// A hard delete of an owner-only page also marks every row derived from it through `derivation_inputs`,
    /// transitively, so the derived page stays owner-only after its input is gone.
    #[test]
    fn deleting_an_owner_only_page_marks_the_rows_derived_from_it() {
        let store = crate::test_support::store();
        let source: SourceInput =
            serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))
                .unwrap();
        store.upsert_source(&source).unwrap();
        put(&store, "vault", "notes/vault", "note", json!({}));
        put(&store, "default", "atoms/one", "atom", json!({}));
        put(&store, "default", "notes/summary", "note", json!({}));
        let id = |source: &str, slug: &str| {
            read_page(&*store.read().unwrap(), source, slug)
                .unwrap()
                .unwrap()
                .id
                .to_string()
        };
        let edge = |derived: String, input: String| {
            let args: crate::generations::DerivationInputsArgs = serde_json::from_value(json!({
                "derived": { "table": "pages", "id": derived }, "sourceId": "default",
                "inputs": [{ "table": "pages", "id": input }],
            }))
            .unwrap();
            store.record_derivation_inputs(&args).unwrap();
        };
        edge(id("default", "atoms/one"), id("vault", "notes/vault"));
        edge(id("default", "notes/summary"), id("default", "atoms/one"));
        assert!(!marked(&store, "default", "notes/summary"));
        store.delete_page("notes/vault", Some("vault")).unwrap();
        assert!(marked(&store, "default", "atoms/one"));
        assert!(marked(&store, "default", "notes/summary"));
    }

    /// A hard delete of an owner-only fact, take or timeline row (not of its page) marks the row and what was derived
    /// from it, as v322's triggers on those tables do; deleting an open fact marks nothing.
    #[test]
    fn deleting_an_owner_only_fact_take_or_timeline_row_marks_what_was_derived_from_it() {
        let store = crate::test_support::store();
        let source: SourceInput =
            serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))
                .unwrap();
        store.upsert_source(&source).unwrap();
        put(&store, "vault", "notes/vault", "note", json!({}));
        for slug in [
            "notes/from-fact",
            "notes/from-take",
            "notes/from-timeline",
            "notes/from-open",
        ] {
            put(&store, "default", slug, "note", json!({}));
        }
        let page_id = |source: &str, slug: &str| {
            read_page(&*store.read().unwrap(), source, slug)
                .unwrap()
                .unwrap()
                .id
        };
        let fact = |source: &str, text: &str| -> u64 {
            let args: crate::facts::InsertFactArgs = serde_json::from_value(json!({
                "input": { "fact": text, "entity_slug": "people/a", "source": "mcp:remember" }, "sourceId": source,
            }))
            .unwrap();
            store.insert_fact(&args).unwrap()["id"].as_u64().unwrap()
        };
        let held_fact = fact("vault", "a vault claim");
        let open_fact = fact("default", "an open claim");
        let vault = page_id("vault", "notes/vault");
        let take: crate::takes::TakeInput = serde_json::from_value(json!({
            "page_id": vault, "row_num": 1, "claim": "a vault take", "kind": "fact", "holder": "self", "weight": 1.0, "active": true,
        }))
        .unwrap();
        store.add_takes_batch(&[take]).unwrap();
        let take_id = crate::takes::page_takes(&*store.read().unwrap(), vault).unwrap()[0].id;
        let entry: crate::timeline::TimelineInput = serde_json::from_value(
            json!({ "date": "2026-05-03", "source": "chat", "summary": "a vault event" }),
        )
        .unwrap();
        let options: crate::timeline::AddTimelineOptions =
            serde_json::from_value(json!({ "sourceId": "vault" })).unwrap();
        store
            .add_timeline_entry("notes/vault", &entry, &options)
            .unwrap();
        let timeline = timeline_rows(&*store.read().unwrap(), Some(vault)).unwrap()[0].clone();
        let edge = |derived: &str, table: &str, input: u64| {
            let args: crate::generations::DerivationInputsArgs = serde_json::from_value(json!({
                "derived": { "table": "pages", "id": page_id("default", derived).to_string() }, "sourceId": "default",
                "inputs": [{ "table": table, "id": input.to_string() }],
            }))
            .unwrap();
            store.record_derivation_inputs(&args).unwrap();
        };
        edge("notes/from-fact", "facts", held_fact);
        edge("notes/from-take", "takes", take_id);
        edge("notes/from-timeline", "timeline_entries", timeline.id);
        edge("notes/from-open", "facts", open_fact);
        store
            .delete_purged_facts(&[held_fact as i64, open_fact as i64], "vault")
            .unwrap();
        store
            .delete_purged_facts(&[open_fact as i64], "default")
            .unwrap();
        store.delete_purged_takes(&[take_id as i64]).unwrap();
        store
            .write(|tx| crate::timeline::remove_entry(tx, &timeline))
            .unwrap();
        let row_marked =
            |table: &str, id: u64| is_row_marked(&*store.read().unwrap(), table, id).unwrap();
        assert!(
            row_marked("facts", held_fact)
                && row_marked("takes", take_id)
                && row_marked("timeline_entries", timeline.id)
        );
        assert!(marked(&store, "default", "notes/from-fact"));
        assert!(marked(&store, "default", "notes/from-take"));
        assert!(marked(&store, "default", "notes/from-timeline"));
        assert!(!row_marked("facts", open_fact) && !marked(&store, "default", "notes/from-open"));
    }

    /// An older native build (no native-store marker) kept its pages with no held record: this build's open holds the store
    /// when it finds a page, whatever the sources say, because it cannot tell whether an owner-only source ever held them.
    /// A fact alone does the same; a store with nothing in it is not held.
    #[test]
    fn an_older_native_store_with_pages_or_facts_is_held_at_open() {
        let older = |fill: &dyn Fn(&crate::Store)| {
            let kv = crate::test_support::mem_kv();
            let store = reopen(&kv);
            fill(&store);
            strip_native_and_held(&store);
            drop(store);
            kv
        };
        let page = |store: &crate::Store| put(store, "default", "notes/heron", "note", json!({}));
        let fact = |store: &crate::Store| {
            let args: crate::facts::InsertFactsArgs = serde_json::from_value(json!({
                "sourceId": "default",
                "rows": [{ "fact": "heron", "entity_slug": "notes/heron", "visibility": "world", "source": "fence" }],
            }))
            .unwrap();
            store.insert_facts(&args).unwrap();
        };
        for (what, fill, expect) in [
            ("a page", &page as &dyn Fn(&crate::Store), true),
            ("a fact", &fact as &dyn Fn(&crate::Store), true),
            ("nothing", &|_: &crate::Store| {}, false),
        ] {
            let kv = older(fill);
            let store = reopen(&kv);
            assert_eq!(
                store.owner_only_mark_state().unwrap().held,
                expect,
                "an older native store holding {what}"
            );
            assert_eq!(held(&*store.read().unwrap()).unwrap(), expect, "{what}");
            assert!(store.read().unwrap().get(&native_key()).unwrap().is_some());
        }
    }

    /// A native store as v0.60.789.0 left it: it writes the marker `1` even when a formerly owner-only source is open
    /// already, and it never wrote the held record for that source. The writes are made directly, as that build made
    /// them: a page, a source that was owner-only and is open now, marker `1`, no held record.
    fn v789_store(page: bool) -> std::sync::Arc<dyn crate::kv::Kv> {
        let kv = crate::test_support::mem_kv();
        let store = reopen(&kv);
        if page {
            put(&store, "default", "notes/heron", "note", json!({}));
        }
        store
            .write(|tx| {
                let mut record =
                    crate::sources::read_source(&*tx, crate::sources::DEFAULT_SOURCE)?.unwrap();
                record.id = "vault".to_owned();
                record.name = Some("Vault".to_owned());
                record.config = serde_json::from_value(json!({ "owner_only": false })).unwrap();
                crate::put_json(tx, &crate::sources::source_key("vault"), &record)?;
                tx.put(&native_key(), b"1")?;
                tx.delete(&keys::meta(HELD))
            })
            .unwrap();
        assert!(!held(&*store.read().unwrap()).unwrap());
        drop(store);
        kv
    }

    /// v0.60.789.0 wrote the native marker `1` on a store that already held pages, with its owner-only source made
    /// public and no held record. This build must not trust that marker: its open runs the older-store check once, holds
    /// the brain, and rewrites the marker as `2`, so the second open does not check again. A store with nothing in it is
    /// not held, and a store this build made carries `2` from the start.
    #[test]
    fn a_store_v0_60_789_opened_is_held_by_the_older_store_check() {
        let kv = v789_store(true);
        let store = reopen(&kv);
        assert!(
            store.owner_only_mark_state().unwrap().held,
            "a v0.60.789.0 store with pages was not held"
        );
        assert!(held(&*store.read().unwrap()).unwrap());
        assert_eq!(
            store.read().unwrap().get(&native_key()).unwrap().as_deref(),
            Some(&b"2"[..])
        );
        drop(store);

        // A v0.60.789.0 store with nothing in it has nothing to hold; it still moves to marker `2`.
        let kv2 = v789_store(false);
        let store = reopen(&kv2);
        assert!(
            !store.owner_only_mark_state().unwrap().held,
            "an empty v0.60.789.0 store was held"
        );
        assert_eq!(
            store.read().unwrap().get(&native_key()).unwrap().as_deref(),
            Some(&b"2"[..])
        );
        drop(store);

        let kv3 = crate::test_support::mem_kv();
        let store = reopen(&kv3);
        put(&store, "default", "notes/heron", "note", json!({}));
        assert_eq!(
            store.read().unwrap().get(&native_key()).unwrap().as_deref(),
            Some(&b"2"[..]),
            "a store this build made does not carry marker 2"
        );
        drop(store);
        let store = reopen(&kv3);
        assert!(
            !store.owner_only_mark_state().unwrap().held,
            "a store this build made, with a page, was held"
        );
        drop(store);
        // The check ran once: a hold cleared by hand on the checked store stays cleared on the next open.
        let store = reopen(&kv);
        store.write(|tx| tx.delete(&keys::meta(HELD))).unwrap();
        drop(store);
        let store = reopen(&kv);
        assert!(
            !store.owner_only_mark_state().unwrap().held,
            "the older-store check ran again on marker 2"
        );
    }

    /// The first open of a v0.60.789.0 store may be read-only: it writes nothing, so the hold it cannot record is
    /// assumed, a non-owner read in the closed form is refused as on a held brain, and no byte of the files changes.
    #[test]
    fn a_store_v0_60_789_opened_read_only_is_held_and_unchanged() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/test-tmp")
            .join(format!("v789-read-only-{}", std::process::id()))
            .join("brain");
        let _ = std::fs::remove_dir_all(&dir);
        let store = crate::Store::open_dir(&dir, Default::default()).unwrap();
        put(
            &store,
            "default",
            "notes/heron",
            "note",
            json!({ "visibility": "world" }),
        );
        store
            .write(|tx| {
                tx.put(&native_key(), b"1")?;
                tx.delete(&keys::meta(HELD))
            })
            .unwrap();
        store.close();
        let files = || -> Vec<(String, Vec<u8>)> {
            let mut out: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .map(|e| {
                    let path = e.unwrap().path();
                    (
                        path.file_name().unwrap().to_string_lossy().into_owned(),
                        std::fs::read(&path).unwrap(),
                    )
                })
                .collect();
            out.sort();
            out
        };
        let before = files();
        let store = crate::Store::open_dir_read_only(&dir).unwrap();
        let held_now = store.owner_only_mark_state().unwrap().held;
        store.close();
        let unchanged = before == files();
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
        assert!(
            held_now,
            "a v0.60.789.0 store opened read-only was not held"
        );
        assert!(unchanged, "a read-only open changed a file");
    }

    /// Removes what an older native build's store lacks: the native-store marker and the held record.
    fn strip_native_and_held(store: &crate::Store) {
        store
            .write(|tx| {
                tx.delete(&native_key())?;
                tx.delete(&keys::meta(HELD))
            })
            .unwrap();
        assert!(!held(&*store.read().unwrap()).unwrap());
    }

    /// The first open of an older native store may be read-only (a doctor, a backup, a shadow reader): it writes nothing,
    /// so the hold it cannot record is assumed for as long as that handle reads. A non-owner read in the closed form is
    /// refused as on a held brain, an owner read still answers, and no byte of the store's files changes.
    #[test]
    fn an_older_native_store_first_opened_read_only_is_held_and_unchanged() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/test-tmp")
            .join(format!("older-native-read-only-{}", std::process::id()))
            .join("brain");
        let _ = std::fs::remove_dir_all(&dir);
        let store = crate::Store::open_dir(&dir, Default::default()).unwrap();
        put(
            &store,
            "default",
            "notes/heron",
            "note",
            json!({ "visibility": "world" }),
        );
        strip_native_and_held(&store);
        store.close();

        let files = || -> Vec<(String, Vec<u8>)> {
            let mut out: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .map(|e| {
                    let path = e.unwrap().path();
                    (
                        path.file_name().unwrap().to_string_lossy().into_owned(),
                        std::fs::read(&path).unwrap(),
                    )
                })
                .collect();
            out.sort();
            out
        };
        let before = files();
        let store = crate::Store::open_dir_read_only(&dir).unwrap();
        assert!(
            store.owner_only_mark_state().unwrap().held,
            "an older native store opened read-only was not held"
        );
        let search = |form: &str| {
            let options: crate::keyword::KeywordOptions = serde_json::from_value(json!({
                "excludePrivate": { "honorAliases": true, "entityPrivacy": true, "ownerOnly": form },
            }))
            .unwrap();
            store
                .search_keyword_arm("heron", "heron", &options)
                .unwrap()
        };
        assert!(search("closed").is_empty(), "a non-owner read saw the page");
        assert_eq!(search("off").len(), 1, "the owner read lost the page");
        store.close();
        assert!(before == files(), "a read-only open changed a file");
    }
}
