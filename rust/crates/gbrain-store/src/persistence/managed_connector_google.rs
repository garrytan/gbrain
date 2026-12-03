//! The Google connector sync's statements (`runSyncStatement`, src/core/engine-sql/managed-connector-statements.ts; row
//! 74a, the Google kind). The sync reads its pages back by frontmatter key (the person page of a contact id, the calendar
//! page of an event id, the email pages of a full run's delete pass), reads a page's labels before it renders over it and
//! the pages at a path before it deletes them, seeds its loop re-checks from the email pages and the open loops, and runs
//! the staleness pass over extracted commitment loops (in-crate tests: managed_connector_store_tests.rs).
//!
//! Each name answers what its Postgres text answers, from the records the store keeps: pages from `pages.rs`, loops from
//! `facts/loops.rs` (the staleness pass is its [`mark_stale_extracted`], the code the typed loop members use).
//! `frontmatter->>'key'` is [`arrow_text`]. Postgres returns the rows of a statement with no `ORDER BY` in scan order and
//! picks any row for a `LIMIT 1` with none; the store answers in page or loop id order, the order rows were inserted.
//! Text compares in byte order (the C collation): the ISO dates and Gmail ids the sync compares order the same way.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::managed_sync_store::{rows, text};
use crate::cli_reads::entities::arrow_text;
use crate::env::{Env, iso};
use crate::error::Result;
use crate::facts::loops::{all_rows, mark_stale_extracted};
use crate::kv::{KvRead, KvWrite};
use crate::pages::{PageRecord, all_pages, read_page};

/// `frontmatter->>'key'` of a page.
fn field(pg: &PageRecord, key: &str) -> Option<String> {
    pg.frontmatter.get(key).and_then(arrow_text)
}

/// The live pages of `source`, in id order.
fn live_pages(read: &dyn KvRead, source: &str) -> Result<Vec<PageRecord>> {
    let mut pages: Vec<PageRecord> = all_pages(read)?
        .into_iter()
        .filter(|pg| pg.source_id == source && pg.deleted_at_us.is_none())
        .collect();
    pages.sort_by_key(|pg| pg.id);
    Ok(pages)
}

/// The `source_path` of the first live page of `source` that `keep` admits, as one row (`LIMIT 1`), or no row.
fn first_path(
    read: &dyn KvRead,
    source: &str,
    keep: impl Fn(&PageRecord) -> bool,
) -> Result<Value> {
    Ok(rows(
        live_pages(read, source)?
            .into_iter()
            .find(|pg| keep(pg))
            .map(|pg| json!({ "source_path": pg.source_path }))
            .into_iter()
            .collect(),
    ))
}

/// One read statement of the Google connector sync, or `None` for a name this module does not answer.
pub(super) fn read(
    read: &dyn KvRead,
    env: &dyn Env,
    name: &str,
    p: &[Value],
) -> Result<Option<Value>> {
    Ok(Some(match name {
        // The live `emails/` pages with their frontmatter (`slug LIKE 'emails/%'`).
        "google_email_pages" => rows(
            live_pages(read, &text(p, 0)?)?
                .into_iter()
                .filter(|pg| pg.slug.starts_with("emails/"))
                .map(|pg| {
                    json!({
                        "slug": pg.slug, "source_path": pg.source_path, "frontmatter": Value::Object(pg.frontmatter.into_inner()),
                    })
                })
                .collect(),
        ),
        // The live `email` pages with a thread id whose `date` is at or after `$2`, and whose thread has no open
        // reply-owed loop in the source (`NOT EXISTS ... open_loops`).
        "google_grace_backfill_pages" => {
            let (source, since) = (text(p, 0)?, text(p, 1)?);
            let held: Vec<String> = all_rows(read, "google_grace_backfill_pages")?
                .into_iter()
                .filter(|(_, l)| {
                    l.source_id == source
                        && l.status == "open"
                        && matches!(
                            l.loop_type.as_str(),
                            "unanswered_inbound" | "unanswered_outbound"
                        )
                })
                .filter_map(|(_, l)| l.thread_id)
                .collect();
            rows(
                live_pages(read, &source)?
                    .into_iter()
                    .filter(|pg| pg.page_type == "email")
                    .filter_map(|pg| {
                        let thread = field(&pg, "thread_id")?;
                        let date = field(&pg, "date")?;
                        (date.as_str() >= since.as_str() && !held.contains(&thread))
                            .then(|| json!({ "slug": pg.slug, "thread_id": thread }))
                    })
                    .collect(),
            )
        }
        // `DISTINCT ON (counterparty_email COLLATE "C")` over the source's open `unanswered_inbound` loops with an email
        // and a thread, newest activity first, each with `n`, its counterparty's loop count (`count(*) OVER (PARTITION
        // BY counterparty_email)`), in counterparty byte order. Of two loops with the same newest activity, the lower id.
        "google_sender_backfill_threads" => {
            let source = text(p, 0)?;
            let mut by_sender: BTreeMap<String, (i64, crate::facts::loops::LoopRecord)> =
                BTreeMap::new();
            for (_, l) in all_rows(read, "google_sender_backfill_threads")? {
                let (Some(email), Some(_)) = (l.counterparty_email.clone(), l.thread_id.as_ref())
                else {
                    continue;
                };
                if l.source_id != source || l.status != "open" || l.loop_type != "unanswered_inbound" {
                    continue;
                }
                match by_sender.get_mut(&email) {
                    None => {
                        by_sender.insert(email, (1, l));
                    }
                    Some((n, newest)) => {
                        *n += 1;
                        if l.last_activity_at_us > newest.last_activity_at_us {
                            *newest = l;
                        }
                    }
                }
            }
            rows(
                by_sender
                    .into_values()
                    .map(|(n, l)| {
                        json!({
                            "thread_id": l.thread_id, "page_slug": l.page_slug, "n": n,
                            "last_activity_at": iso(l.last_activity_at_us),
                        })
                    })
                    .collect(),
            )
        }
        // The person page of a Google contact id (`frontmatter->>'google_contact_id' = $2`).
        "google_contact_page_path" => {
            let contact = text(p, 1)?;
            first_path(read, &text(p, 0)?, |pg| {
                field(pg, "google_contact_id").as_deref() == Some(contact.as_str())
            })?
        }
        // The calendar page of an event id (`slug LIKE 'calendar/%' AND frontmatter->>'event_id' = $2`).
        "google_event_page_path" => {
            let event = text(p, 1)?;
            first_path(read, &text(p, 0)?, |pg| {
                pg.slug.starts_with("calendar/")
                    && field(pg, "event_id").as_deref() == Some(event.as_str())
            })?
        }
        // The live calendar pages with an event id, with that id and their `start`.
        "google_calendar_pages" => rows(
            live_pages(read, &text(p, 0)?)?
                .into_iter()
                .filter(|pg| pg.slug.starts_with("calendar/"))
                .filter_map(|pg| {
                    let event = field(&pg, "event_id")?;
                    Some(json!({
                        "source_path": pg.source_path, "event_id": event, "start_iso": field(&pg, "start"),
                    }))
                })
                .collect(),
        ),
        // The type and frontmatter of the live page at (source, slug).
        "live_page_labels" => rows(
            read_page(read, &text(p, 0)?, &text(p, 1)?)?
                .filter(|pg| pg.deleted_at_us.is_none())
                .map(|pg| json!({ "type": pg.page_type, "frontmatter": Value::Object(pg.frontmatter.into_inner()) }))
                .into_iter()
                .collect(),
        ),
        // The slugs of the live pages at a source path.
        "live_page_slugs_by_path" => {
            let path = text(p, 1)?;
            rows(
                live_pages(read, &text(p, 0)?)?
                    .into_iter()
                    .filter(|pg| pg.source_path.as_deref() == Some(path.as_str()))
                    .map(|pg| json!({ "slug": pg.slug }))
                    .collect(),
            )
        }
        // Row 74a, the Apple Contacts kind (managed_connector_apple.rs).
        _ => return super::managed_connector_apple::read(read, env, name, p),
    }))
}

/// One write statement of the Google connector sync (its `RETURNING` rows), or `None` for a name this module does not
/// answer.
pub(super) fn write(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    name: &str,
    p: &[Value],
) -> Result<Option<Value>> {
    Ok(Some(match name {
        // The staleness pass: the ids of the extracted commitment loops it closed (`RETURNING id`). It runs outside a
        // publication (after the run's holds complete), so it takes no claim fence.
        "stale_extracted_loops" => rows(
            mark_stale_extracted(tx, &text(p, 0)?, env.now_micros())?
                .into_iter()
                .map(|id| json!({ "id": id }))
                .collect(),
        ),
        _ => return Ok(None),
    }))
}
