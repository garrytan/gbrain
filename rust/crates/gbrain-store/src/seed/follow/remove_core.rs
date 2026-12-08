//! The follow spec of the core and privacy relations.

use super::{Custom, Follow, Identity, Mode, Replace, number, text};
use crate::error::Result;
use crate::guest_promotions::Holder;
use crate::kv::{KvRead, KvWrite};
use crate::pages::{read_page_by_id, write_page};
use crate::{keys, seed::Importer, seed::Losses, seed::Outcome, seed::decode::Row};

/// A column the remover finds the row by; a missing one is a row it cannot locate.
macro_rules! need {
    ($id:expr, $col:expr) => {
        match text($id, $col) {
            Some(v) => v,
            None => return Ok(false),
        }
    };
    ($id:expr, $col:expr, $t:ty) => {
        match number::<$t>($id, $col) {
            Some(v) => v,
            None => return Ok(false),
        }
    };
}
pub(super) use need;

const fn follow(identity: &'static [&'static str], remove: super::Remover) -> Follow {
    keyed(identity, &[], remove)
}

/// A relation with unique natural keys besides its primary key: `unique` names the column sets.
const fn keyed(
    identity: &'static [&'static str],
    unique: &'static [&'static [&'static str]],
    remove: super::Remover,
) -> Follow {
    Follow {
        identity,
        unique,
        remove: Some(remove),
        replace: Replace::ByRemove,
    }
}

pub(super) static SPECS: &[(&str, Follow)] = &[
    // The store has no source delete, so a source is replaced in place and never removed.
    (
        "sources",
        Follow {
            identity: &["id"],
            unique: &[],
            remove: None,
            replace: Replace::Import,
        },
    ),
    ("config", follow(&["key"], remove_config)),
    (
        "pages",
        Follow {
            identity: &["id", "source_id", "slug"],
            unique: &[&["source_id", "slug"]],
            remove: Some(remove_page),
            replace: Replace::Custom(Custom {
                release: release_page,
                store: store_page,
            }),
        },
    ),
    (
        "tags",
        keyed(
            &["id", "page_id", "tag"],
            &[&["page_id", "tag"]],
            remove_tag,
        ),
    ),
    (
        "content_chunks",
        keyed(
            &["id", "page_id", "chunk_index"],
            &[&["page_id", "chunk_index"]],
            remove_chunk,
        ),
    ),
    (
        "links",
        keyed(
            &[
                "id",
                "from_page_id",
                "to_page_id",
                "link_type",
                "link_source",
                "origin_page_id",
            ],
            &[&[
                "from_page_id",
                "to_page_id",
                "link_type",
                "link_source",
                "origin_page_id",
            ]],
            remove_link,
        ),
    ),
    (
        "timeline_entries",
        keyed(
            &[
                "id",
                "page_id",
                "date",
                "summary",
                "source",
                "event_page_id",
            ],
            &[&["page_id", "date", "summary", "source"]],
            remove_timeline,
        ),
    ),
    (
        "slug_aliases",
        keyed(
            &["id", "source_id", "alias_slug"],
            &[&["source_id", "alias_slug"]],
            remove_slug_alias,
        ),
    ),
    (
        "page_aliases",
        keyed(
            &["id", "source_id", "alias_norm", "slug", "origin"],
            &[&["source_id", "alias_norm", "slug", "origin"]],
            remove_page_alias,
        ),
    ),
    (
        "facts",
        keyed(
            &[
                "id",
                "source_id",
                "source_markdown_slug",
                "row_num",
                "entity_slug",
                "dimension",
                "value_hash",
                "valid_from",
            ],
            &[
                &["source_id", "source_markdown_slug", "row_num"],
                &[
                    "source_id",
                    "entity_slug",
                    "dimension",
                    "value_hash",
                    "source_markdown_slug",
                    "valid_from",
                ],
            ],
            remove_fact,
        ),
    ),
    (
        "takes",
        keyed(
            &["id", "page_id", "row_num"],
            &[&["page_id", "row_num"]],
            remove_take,
        ),
    ),
    (
        "owner_only_marks",
        follow(&["row_table", "row_id"], remove_mark),
    ),
    (
        "slug_rename_history",
        follow(&["source_id", "old_slug", "new_slug"], remove_rename),
    ),
    (
        "fact_withdrawals",
        follow(
            &["source_id", "visibility", "subject", "fact_hash"],
            remove_withdrawal,
        ),
    ),
    (
        "page_purges",
        follow(&["source_id", "content_hash"], remove_purge),
    ),
    ("oauth_clients", follow(&["client_id"], remove_client)),
    ("guest_sources", follow(&["source_id"], remove_guest_source)),
    ("guest_marks", follow(&["page_id"], remove_guest_mark)),
    // The link tuple is in the identity, with no `unique` key: a brain that skipped the unique index (it held
    // duplicates) holds several rows of one tuple, and the remover keeps the promotion while one of them lives.
    (
        "guest_promotions",
        follow(
            &["id", "guest_page_id", "target_source_id", "target_slug"],
            remove_guest_promotion,
        ),
    ),
];

/// `version` is the store's own schema version; the store's migrations own it.
fn remove_config(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    let key = need!(id, "key");
    if key == "version" {
        return Ok(false);
    }
    let stored = keys::text(keys::CONFIG, &[key]);
    if tx.get(&stored)?.is_none() {
        return Ok(false);
    }
    tx.delete(&stored)?;
    Ok(true)
}

fn remove_page(tx: &mut dyn KvWrite, id: &Identity, mode: Mode) -> Result<bool> {
    let page_id = need!(id, "id", u64);
    let Some(page) = read_page_by_id(&*tx, page_id)? else {
        return Ok(false);
    };
    match mode {
        Mode::Delete => crate::pages::remove_page(tx, &page)?,
        Mode::Replace => crate::pages::remove_page_own_state(tx, &page)?,
    }
    Ok(true)
}

/// A changed page keeps what hangs off it: its chunks, links, timeline entries, tags and the rest.
/// Its own records are removed first; the new row is stored after, and its tags, which ride in the
/// page record but are rows of their own, are put back.
fn release_page(tx: &mut dyn KvWrite, row: &Row) -> Result<Option<serde_json::Value>> {
    let Some(old) = read_page_by_id(&*tx, row.req_id("id")?)? else {
        return Ok(None);
    };
    crate::pages::remove_page_own_state(tx, &old)?;
    Ok(Some(serde_json::to_value((&old.tags, &old.tag_sources))?))
}

fn store_page(
    tx: &mut dyn KvWrite,
    row: &Row,
    losses: &mut Losses,
    import: Importer,
    carry: Option<&serde_json::Value>,
) -> Result<Outcome> {
    let outcome = import(tx, row, losses)?;
    if let Some(carry) = carry
        && let Some(mut page) = read_page_by_id(&*tx, row.req_id("id")?)?
    {
        (page.tags, page.tag_sources) = serde_json::from_value(carry.clone())?;
        write_page(tx, &page)?;
    }
    Ok(outcome)
}

fn remove_tag(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    let page_id = need!(id, "page_id", u64);
    let tag = need!(id, "tag");
    let Some(mut page) = read_page_by_id(&*tx, page_id)? else {
        return Ok(false);
    };
    if !page.tags.iter().any(|t| t == tag) {
        return Ok(false);
    }
    page.tags.retain(|t| t != tag);
    page.tag_sources.remove(tag);
    write_page(tx, &page)?;
    Ok(true)
}

fn remove_chunk(tx: &mut dyn KvWrite, id: &Identity, mode: Mode) -> Result<bool> {
    let page_id = need!(id, "page_id", u64);
    let index = need!(id, "chunk_index", u32);
    crate::chunks::remove_chunk(tx, page_id, index, mode == Mode::Delete)
}

fn remove_link(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::links::remove_link(tx, need!(id, "from_page_id", u64), need!(id, "id", u64))
}

fn remove_timeline(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::timeline::remove_entry_by_id(
        tx,
        need!(id, "page_id", u64),
        need!(id, "date"),
        need!(id, "id", u64),
    )
}

fn remove_slug_alias(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::aliases::remove_slug_alias(tx, need!(id, "source_id"), need!(id, "alias_slug"))
}

fn remove_page_alias(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::aliases::remove_page_alias(
        tx,
        need!(id, "source_id"),
        need!(id, "alias_norm"),
        need!(id, "slug"),
        need!(id, "origin"),
    )
}

fn remove_fact(tx: &mut dyn KvWrite, id: &Identity, mode: Mode) -> Result<bool> {
    crate::facts::remove_fact(
        tx,
        &crate::seed::seed_trust(),
        need!(id, "id", u64),
        mode == Mode::Delete,
    )
}

fn remove_take(tx: &mut dyn KvWrite, id: &Identity, mode: Mode) -> Result<bool> {
    crate::takes::remove_take(tx, need!(id, "id", u64), mode == Mode::Replace)
}

fn remove_mark(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    match need!(id, "row_table") {
        // The row id of a global mark is a name, not a number.
        "*" => crate::owner_only_marks::remove_global_mark(tx, need!(id, "row_id")),
        table @ ("pages" | "facts" | "takes" | "timeline_entries") => {
            // A row id spelled other than its number (`'007'`) names no row on the primary, so its removal unmarks
            // none here: the mark of row 7 may still stand as `'7'` (`mark_row_id`).
            let Some(row_id) = crate::owner_only_marks::mark_row_id(need!(id, "row_id")) else {
                return Ok(false);
            };
            if table == "pages" {
                crate::owner_only_marks::remove_mark(tx, row_id)
            } else {
                crate::owner_only_marks::remove_row_mark(tx, table, row_id)
            }
        }
        _ => Ok(false),
    }
}

fn remove_rename(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::aliases::remove_rename(
        tx,
        need!(id, "source_id"),
        need!(id, "old_slug"),
        need!(id, "new_slug"),
    )
}

fn remove_withdrawal(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::trust::withdrawals::remove_withdrawal(
        tx,
        [
            need!(id, "source_id"),
            need!(id, "visibility"),
            need!(id, "subject"),
            need!(id, "fact_hash"),
        ],
    )
}

fn remove_purge(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::facts::remove_purge(tx, need!(id, "source_id"), need!(id, "content_hash"))
}

fn remove_guest_source(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::guest_sources::remove_row(tx, need!(id, "source_id"))
}

fn remove_guest_mark(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::guest_marks::remove_mark(tx, need!(id, "page_id", u64))
}

/// The store keeps one promotion per `(guest page, target)`, so a row the primary deleted takes it away only when no
/// other row can still hold the same tuple; else the promotion stays. Another row can hold the tuple when its entry
/// names it, or when its entry has no tuple (written before the identity carried it): such a row may hold any tuple,
/// whatever record names it, because an older build handed a deleted row's record to a row with no tuple of another
/// promotion. The record then names the smallest row whose entry names the tuple. When only rows with no tuple are left,
/// the record keeps its id and is marked unproven (`PromotionRecord::holder_unproven`) instead of naming one of them.
/// An entry with no tuple finds the tuple of the row to remove from the record that names the row, and its delete or
/// replacement also takes away each marked record no other row may hold. A promotion may therefore stay longer than the
/// primary's rows hold it (until a reconcile gives every entry its tuple, a row of its tuple is stored again, or the last
/// row with no tuple goes), never shorter.
fn remove_guest_promotion(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    use crate::guest_promotions::remove_promotion_at;
    let promotion = need!(id, "id", u64);
    let records = crate::guest_promotions::stored_promotions(&*tx)?;
    let mut entries = Vec::new();
    super::for_each_entry(&*tx, "guest_promotions", &mut |_, entry| {
        let other = &entry.identity;
        if let Some(n) = number::<u64>(other, "id").filter(|n| *n != promotion) {
            entries.push((n, entry_tuple(other)));
        }
        true
    })?;
    if let Some(tuple) = entry_tuple(id) {
        let holder = holder_of(&entries, &tuple);
        return remove_promotion_at(tx, promotion, tuple.0, &tuple.1, &tuple.2, holder);
    }
    // An entry with no tuple: a record that names its row gives a tuple it held. That name is no proof (an older build
    // handed records to rows of another promotion, so more than one record may name the row), so every record that
    // names it is checked without it, and so is every marked record, which the row may also hold. A row being replaced
    // is stored again at once, so a record its new version holds comes back naming it.
    let mut removed = false;
    for (tuple, record) in records
        .iter()
        .filter(|(_, r)| r.id == promotion || r.holder_unproven)
    {
        let holder = holder_of(&entries, tuple);
        if record.id == promotion || holder != Holder::Unproven {
            removed |= remove_promotion_at(tx, record.id, tuple.0, &tuple.1, &tuple.2, holder)?;
        }
    }
    Ok(removed)
}

/// After a follow call on `guest_promotions`, each marked record is judged against the entries the call left: a call
/// that removes or replaces several rows judges each against entries the others have not rewritten yet, and a reconcile
/// gives entries their tuple without removing anything, so a mark no remaining row can hold would otherwise stay.
/// A proven record whose row's entry now names another tuple is judged the same way: a call that moves every row of a
/// tuple to another target releases each against the others' old entries, so the record would name a moved row.
pub(super) fn sweep_marked_promotions(tx: &mut dyn KvWrite) -> Result<()> {
    use crate::guest_promotions::remove_promotion_at;
    let records = crate::guest_promotions::stored_promotions(&*tx)?;
    if records.is_empty() {
        return Ok(());
    }
    let mut entries = Vec::new();
    super::for_each_entry(&*tx, "guest_promotions", &mut |_, entry| {
        if let Some(n) = number::<u64>(&entry.identity, "id") {
            entries.push((n, entry_tuple(&entry.identity)));
        }
        true
    })?;
    for (tuple, record) in &records {
        let moved = !record.holder_unproven
            && entries
                .iter()
                .any(|(n, t)| *n == record.id && t.as_ref().is_some_and(|t| t != tuple));
        if !record.holder_unproven && !moved {
            continue;
        }
        let holder = holder_of(&entries, tuple);
        if holder != Holder::Unproven || moved {
            remove_promotion_at(tx, record.id, tuple.0, &tuple.1, &tuple.2, holder)?;
        }
    }
    Ok(())
}

type Tuple = (u64, String, String);

/// The `(guest page, target source, target slug)` an identity names, if it carries all three.
fn entry_tuple(identity: &Identity) -> Option<Tuple> {
    match (
        number::<u64>(identity, "guest_page_id"),
        text(identity, "target_source_id"),
        text(identity, "target_slug"),
    ) {
        (Some(page), Some(source), Some(slug)) => Some((page, source.to_owned(), slug.to_owned())),
        _ => None,
    }
}

/// Which of the other rows `entries` (id and tuple of each) holds `tuple`: the smallest whose entry names it, else
/// unproven while any row has no tuple, else none.
///
/// A row with no tuple is unproven even when a record of another tuple names it: the build before 767d41f457 handed a
/// deleted row's record to a row with no tuple of another promotion, so a record's name does not prove which tuple
/// the row holds. The promotion stays until a reconcile gives every entry its tuple or the last such row goes.
fn holder_of(entries: &[(u64, Option<Tuple>)], tuple: &Tuple) -> Holder {
    let exact = entries
        .iter()
        .filter(|(_, t)| t.as_ref() == Some(tuple))
        .map(|(n, _)| *n)
        .min();
    match exact {
        Some(n) => Holder::Row(n),
        None if entries.iter().any(|(_, t)| t.is_none()) => Holder::Unproven,
        None => Holder::None,
    }
}

/// Whether an older call would overwrite the record of a newer row: the record at the row's tuple names another row
/// whose entry is at a generation above the call's. The store keeps one record per tuple, so the older row is not
/// stored; its entry still is (it holds the tuple when the newer row goes). A record whose row has no entry, or one at
/// or below the call's generation, is replaced as before.
pub(super) fn promotion_shadowed(read: &dyn KvRead, row: &Row, generation: u64) -> Result<bool> {
    let (Some(id), Some(page), Some(source), Some(slug)) = (
        row.id("id")?,
        row.id("guest_page_id")?,
        row.value("target_source_id"),
        row.value("target_slug"),
    ) else {
        return Ok(false);
    };
    let Some(held) = crate::guest_promotions::stored_promotion(read, page, source, slug)? else {
        return Ok(false);
    };
    // A record whose holder is unproven names no live row of the tuple, so it shadows nothing.
    if held.id == id || held.holder_unproven {
        return Ok(false);
    }
    let mut newest = 0;
    super::for_each_entry(read, "guest_promotions", &mut |_, entry| {
        if number::<u64>(&entry.identity, "id") == Some(held.id) {
            newest = entry.generation;
            return false;
        }
        true
    })?;
    Ok(newest > generation)
}

fn remove_client(tx: &mut dyn KvWrite, id: &Identity, _: Mode) -> Result<bool> {
    crate::jobs::remove_client(tx, need!(id, "client_id"))
}
