//! Privacy state: owner-only marks, rename history, fact withdrawals, page purges and the spend
//! columns of OAuth clients.

use super::decode::Row;
use super::{
    Column::{Kept, Unmapped},
    Losses, Outcome, Relation, raise_counter, require_page, require_source,
};
use crate::error::Result;
use crate::kv::KvWrite;

/// In import order.
pub(super) const RELATIONS: &[(&str, &Relation)] = &[
    ("owner_only_marks", &OWNER_ONLY_MARKS),
    ("slug_rename_history", &SLUG_RENAME_HISTORY),
    ("fact_withdrawals", &FACT_WITHDRAWALS),
    ("page_purges", &PAGE_PURGES),
    ("oauth_clients", &OAUTH_CLIENTS),
    ("guest_sources", &GUEST_SOURCES),
    ("guest_marks", &GUEST_MARKS),
    ("guest_promotions", &GUEST_PROMOTIONS),
];

/// Maps the family's "newly stored" answer to the row's outcome.
fn stored(stored: bool) -> Outcome {
    if stored {
        Outcome::Imported
    } else {
        Outcome::Skipped
    }
}

// ---- owner_only_marks ----------------------------------------------------------------------

static OWNER_ONLY_MARKS: Relation = Relation {
    key: &["row_table", "row_id"],
    columns: &[
        ("row_table", Kept),
        ("row_id", Kept),
        ("marked_at", Unmapped(None)),
    ],
    import: import_owner_only_mark,
};

/// The store keeps the mark of a page (`M owner_only_mark/pages/<id>`), the mark of a fact, a take or a timeline entry
/// (`M owner_only_mark/<table>/<id>`) and every global mark (`M owner_only_mark/global/<row_id>`, `('*', row_id)`); its
/// time is not kept. A mark of any other table is dropped as `owner_only_mark_not_a_page`, and a mark whose `row_id` is no
/// database id as `owner_only_mark_not_a_row_id`. A copied mark never holds the brain: the held record comes only from the primary's flag (`Store::seed_owner_only_held`). Reads that cannot honour a
/// mark the store lacks refuse instead of serving an answer the primary would hide.
fn import_owner_only_mark(tx: &mut dyn KvWrite, row: &Row, _: &mut Losses) -> Result<Outcome> {
    let table = row.req("row_table")?;
    if table == "*" {
        return Ok(stored(crate::owner_only_marks::seed_global_mark(
            tx,
            &row.req("row_id")?,
        )?));
    }
    let counter = match table.as_str() {
        "pages" => crate::pages::NEXT_PAGE_ID,
        "facts" => crate::facts::COUNTER,
        "takes" => crate::takes::NEXT_TAKE_ID,
        "timeline_entries" => crate::timeline::NEXT_TIMELINE_ID,
        _ => return Ok(Outcome::Dropped("owner_only_mark_not_a_page")),
    };
    // `row_id` is text on the primary and matches a row only as `id::text`. Text that is no database id (not a number, zero,
    // negative, or past a bigint) protects no row there, so the store drops it: it hides nothing, moves no counter and
    // never stops the import. A number spelled other than its plain decimal (`'007'`) is kept as the mark of the row it
    // spells (`owner_only_marks::mark_row_id`).
    let Some(id) = row
        .req("row_id")?
        .parse::<u64>()
        .ok()
        .filter(|id| *id > 0 && i64::try_from(*id).is_ok())
    else {
        return Ok(Outcome::Dropped("owner_only_mark_not_a_row_id"));
    };
    // A mark outlives its row, so its id can exceed every surviving row: the store must never hand that id to a new row.
    raise_counter(tx, counter, id)?;
    if table == "pages" {
        return Ok(stored(crate::owner_only_marks::seed_mark(tx, id)?));
    }
    Ok(stored(crate::owner_only_marks::seed_row_mark(
        tx, &table, id,
    )?))
}

// ---- slug_rename_history -------------------------------------------------------------------

static SLUG_RENAME_HISTORY: Relation = Relation {
    key: &["source_id", "old_slug", "new_slug"],
    columns: &[
        ("source_id", Kept),
        ("old_slug", Kept),
        ("new_slug", Kept),
        ("created_at", Unmapped(None)),
    ],
    import: import_slug_rename,
};

fn import_slug_rename(tx: &mut dyn KvWrite, row: &Row, _: &mut Losses) -> Result<Outcome> {
    let source = row.req("source_id")?;
    require_source(&*tx, &source)?;
    Ok(stored(crate::aliases::seed_rename(
        tx,
        &source,
        &row.req("old_slug")?,
        &row.req("new_slug")?,
    )?))
}

// ---- fact_withdrawals ----------------------------------------------------------------------

static FACT_WITHDRAWALS: Relation = Relation {
    key: &["source_id", "visibility", "subject", "fact_hash"],
    columns: &[
        ("source_id", Kept),
        ("visibility", Kept),
        ("subject", Kept),
        ("fact_hash", Kept),
        ("withdrawn_at", Kept),
    ],
    import: import_fact_withdrawal,
};

/// The primary's `fact_hash` and `withdrawn_at` are stored as given.
fn import_fact_withdrawal(tx: &mut dyn KvWrite, row: &Row, _: &mut Losses) -> Result<Outcome> {
    let source = row.req("source_id")?;
    require_source(&*tx, &source)?;
    Ok(stored(crate::trust::withdrawals::seed_withdrawal(
        tx,
        [
            &source,
            &row.req("visibility")?,
            &row.text_or("subject", "*"),
            &row.req("fact_hash")?,
        ],
        row.req_ts("withdrawn_at")?,
    )?))
}

// ---- page_purges ---------------------------------------------------------------------------

static PAGE_PURGES: Relation = Relation {
    key: &["source_id", "content_hash"],
    columns: &[
        ("source_id", Kept),
        ("content_hash", Kept),
        ("slug", Kept),
        ("request_id", Kept),
        ("purged_at", Kept),
    ],
    import: import_page_purge,
};

fn import_page_purge(tx: &mut dyn KvWrite, row: &Row, _: &mut Losses) -> Result<Outcome> {
    let source = row.req("source_id")?;
    require_source(&*tx, &source)?;
    Ok(stored(crate::facts::seed_purge(
        tx,
        &source,
        &row.req("content_hash")?,
        (
            &row.req("slug")?,
            row.value("request_id"),
            row.req_ts("purged_at")?,
        ),
    )?))
}

// ---- oauth_clients -------------------------------------------------------------------------

static OAUTH_CLIENTS: Relation = Relation {
    key: &["client_id"],
    columns: &[
        ("client_id", Kept),
        ("client_name", Kept),
        ("scope", Kept),
        ("bound_tools", Kept),
        ("budget_usd_per_day", Kept),
        ("deleted_at", Kept),
        // `whoami`'s `shared` and `listUnboundClientIds` read the member binding.
        ("member_id", Kept),
        // The store keeps only the spend columns and the member binding of a client.
        ("client_secret_hash", Unmapped(None)),
        ("redirect_uris", Unmapped(None)),
        ("grant_types", Unmapped(Some("{client_credentials}"))),
        ("token_endpoint_auth_method", Unmapped(None)),
        ("client_id_issued_at", Unmapped(None)),
        ("client_secret_expires_at", Unmapped(None)),
        ("token_ttl", Unmapped(None)),
        ("source_id", Unmapped(None)),
        ("federated_read", Unmapped(Some("{}"))),
        ("bound_source_id", Unmapped(None)),
        ("bound_brain_id", Unmapped(None)),
        ("bound_slug_prefixes", Unmapped(None)),
        ("bound_max_concurrent", Unmapped(Some("1"))),
        ("surface", Unmapped(None)),
        ("surface_set_by", Unmapped(None)),
        ("allowed_operations", Unmapped(None)),
        ("delegated_slug_prefixes", Unmapped(None)),
        ("delegated_namespace", Unmapped(Some("prefixes"))),
        ("grant_profile", Unmapped(None)),
        ("grant_revision", Unmapped(Some("0"))),
        ("grant_repair_reasons", Unmapped(Some("{}"))),
        ("created_at", Unmapped(None)),
        ("source_grant", Unmapped(None)),
        ("takes_holders", Unmapped(None)),
        ("private_pages", Unmapped(Some("none"))),
        ("private_facts", Unmapped(Some("none"))),
        ("registered_via", Unmapped(None)),
        ("reads_unscoped", Unmapped(None)),
        ("attest_read", Unmapped(None)),
        ("attest_actor", Unmapped(None)),
        ("attest_ops", Unmapped(None)),
        ("attest_sources", Unmapped(None)),
        ("may_act_for", Unmapped(None)),
        ("read_shared_revision", Unmapped(None)),
    ],
    import: import_oauth_client,
};

fn import_oauth_client(tx: &mut dyn KvWrite, row: &Row, _: &mut Losses) -> Result<Outcome> {
    Ok(stored(crate::jobs::seed_client(
        tx,
        (
            &row.req("client_id")?,
            &row.req("client_name")?,
            row.value("scope"),
        ),
        row.text_array("bound_tools")?,
        row.f64("budget_usd_per_day")?,
        (row.ts("deleted_at")?, row.text("member_id")),
    )?))
}

#[cfg(test)]
mod tests;

// ---- guest_sources -------------------------------------------------------------------------

static GUEST_SOURCES: Relation = Relation {
    key: &["source_id"],
    columns: &[
        ("source_id", Kept),
        ("writers", Kept),
        ("trust_ceiling", Kept),
        ("created_at", Unmapped(None)),
    ],
    import: import_guest_source,
};

/// A guest source's record (guest_sources.rs), its writers in the primary's order. Imported after the pages, so the
/// trust stamp's guest rules never refuse the seed's own page rows. The row's time is not kept.
fn import_guest_source(tx: &mut dyn KvWrite, row: &Row, _: &mut Losses) -> Result<Outcome> {
    let source = row.req("source_id")?;
    require_source(&*tx, &source)?;
    let writers = row.text_array("writers")?.unwrap_or_default();
    let ceiling = row.req("trust_ceiling")?;
    Ok(stored(crate::guest_sources::seed_row(
        tx, &source, writers, ceiling,
    )?))
}

// ---- guest_marks ---------------------------------------------------------------------------

static GUEST_MARKS: Relation = Relation {
    key: &["page_id"],
    columns: &[
        ("page_id", Kept),
        ("source_id", Kept),
        ("slug_at_write", Kept),
        ("audience_member", Kept),
        ("group_slug", Kept),
        ("sender_label", Kept),
        ("saved_at", Kept),
        ("writer_kind", Kept),
        ("writer_id", Kept),
        ("request_id", Kept),
        ("created_at", Kept),
    ],
    import: import_guest_mark,
};

/// A guest note's mark (guest_marks.rs), keyed by its page, which the seed imported before it.
fn import_guest_mark(tx: &mut dyn KvWrite, row: &Row, _: &mut Losses) -> Result<Outcome> {
    let page_id = row.req_id("page_id")?;
    require_page(&*tx, page_id)?;
    let mark = crate::guest_marks::MarkRecord {
        source_id: row.req("source_id")?,
        slug_at_write: row.req("slug_at_write")?,
        audience_member: row.req("audience_member")?,
        group_slug: row.req("group_slug")?,
        sender_label: row.req("sender_label")?,
        saved_at_us: row.req_ts("saved_at")?,
        writer_kind: row.req("writer_kind")?,
        writer_id: row.req("writer_id")?,
        request_id: row.value("request_id").map(str::to_owned),
        created_at_us: row.req_ts("created_at")?,
    };
    Ok(stored(crate::guest_marks::seed_mark(tx, page_id, mark)?))
}

// ---- guest_promotions ----------------------------------------------------------------------

static GUEST_PROMOTIONS: Relation = Relation {
    key: &["id"],
    columns: &[
        ("id", Kept),
        ("guest_page_id", Kept),
        ("target_source_id", Kept),
        ("target_slug", Kept),
        ("promoted_by_kind", Kept),
        ("promoted_by_id", Kept),
        ("promoted_at", Kept),
        ("request_id", Kept),
    ],
    import: import_guest_promotion,
};

/// The owner's promotion of a guest note (guest_promotions.rs), keyed by its guest page, which the seed imported before
/// it. The id counter is raised past the row's id, so a later link never reuses it.
fn import_guest_promotion(tx: &mut dyn KvWrite, row: &Row, _: &mut Losses) -> Result<Outcome> {
    let id = row.req_id("id")?;
    let page_id = row.req_id("guest_page_id")?;
    require_page(&*tx, page_id)?;
    raise_counter(tx, crate::guest_promotions::NEXT_GUEST_PROMOTION_ID, id)?;
    let promotion = crate::guest_promotions::PromotionRecord {
        id,
        promoted_by_kind: row.req("promoted_by_kind")?,
        promoted_by_id: row.req("promoted_by_id")?,
        promoted_at_us: row.req_ts("promoted_at")?,
        request_id: row.value("request_id").map(str::to_owned),
        holder_unproven: false,
    };
    let (source, slug) = (row.req("target_source_id")?, row.req("target_slug")?);
    Ok(stored(crate::guest_promotions::seed_promotion(
        tx, page_id, &source, &slug, promotion,
    )?))
}
