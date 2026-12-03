//! The Apple Contacts connector sync's statements (`runSyncStatement`, src/core/engine-sql/managed-connector-statements.ts;
//! row 74a, the Apple Contacts kind). The sync reads its contact pages back by contact id, lists the sources a contact
//! may match a person page in, fingerprints its person-page claims and reads the facts already on that page, and its
//! enrich pass reads the contact cards, the person pages linked to them, those pages' facts and the Google contact pages
//! (in-crate tests: managed_connector_apple_tests.rs). Its review, holder, pending-delete and enrich records are op
//! checkpoints, sent as `checkpoint_keys`, `slice_put` and `checkpoint_delete` (managed_sync_store.rs).
//!
//! Each name answers what its Postgres text answers, from the records the store keeps: pages from `pages.rs`, sources
//! from `sources.rs`, facts from `facts.rs` (`gbrain_fact_fingerprint` is its [`fact_fingerprint`]) and identity rows
//! from `entity_identities.rs`. `frontmatter->>'key'` is [`arrow_text`] and `frontmatter ? 'key'` is a top-level key.
//! The connector kinds the source filters exclude arrive as `$2`. Postgres picks any row for a `LIMIT 1` with no
//! `ORDER BY`; the store answers in page id order. Text orders in byte order (the C collation), as each text asks.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};

use super::managed_sync_store::{rows, text, texts};
use crate::cli_reads::entities::arrow_text;
use crate::entity_identities::all_records;
use crate::env::Env;
use crate::error::Result;
use crate::facts::{FactRecord, fact_fingerprint, source_rows};
use crate::kv::KvRead;
use crate::pages::{PageRecord, all_pages, read_page_by_id};
use crate::sources::{SourceRecord, all_sources};

/// The page key that holds a contact id.
const CONTACT_ID: &str = "apple_contact_id";

/// `frontmatter->>'key'` of a page.
fn field(pg: &PageRecord, key: &str) -> Option<String> {
    pg.frontmatter.get(key).and_then(arrow_text)
}

/// `COALESCE(config->>'kind','')` of a source.
fn kind(s: &SourceRecord) -> String {
    s.config
        .get("kind")
        .and_then(arrow_text)
        .unwrap_or_default()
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

/// The first live page of `source` whose contact id is `id` (`LIMIT 1`).
fn contact_page(read: &dyn KvRead, source: &str, id: &str) -> Result<Option<PageRecord>> {
    Ok(live_pages(read, source)?
        .into_iter()
        .find(|pg| field(pg, CONTACT_ID).as_deref() == Some(id)))
}

/// Active: `expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())`.
fn active(f: &FactRecord, now: i64) -> bool {
    f.expired_at_us.is_none() && f.valid_until_us.is_none_or(|until| until > now)
}

/// One read statement of the Apple Contacts connector sync, or `None` for a name this module does not answer.
pub(super) fn read(
    read: &dyn KvRead,
    env: &dyn Env,
    name: &str,
    p: &[Value],
) -> Result<Option<Value>> {
    Ok(Some(match name {
        // The path of the live contact page of a contact id.
        "apple_contacts_contact_path" => rows(
            contact_page(read, &text(p, 0)?, &text(p, 1)?)?
                .map(|pg| json!({ "source_path": pg.source_path }))
                .into_iter()
                .collect(),
        ),
        // The slug and frontmatter of the live contact page of a contact id.
        "apple_contacts_contact_page" => rows(
            contact_page(read, &text(p, 0)?, &text(p, 1)?)?
                .map(|pg| json!({ "slug": pg.slug, "frontmatter": Value::Object(pg.frontmatter.into_inner()) }))
                .into_iter()
                .collect(),
        ),
        // The contact id of each live page of the source that has the key (a null value reads as null).
        "apple_contacts_owned_ids" => rows(
            live_pages(read, &text(p, 0)?)?
                .into_iter()
                .filter(|pg| pg.frontmatter.contains_key(CONTACT_ID))
                .map(|pg| json!({ "id": field(&pg, CONTACT_ID) }))
                .collect(),
        ),
        // The active sources other than `$1` whose kind is not one of `$2`, in byte order.
        "apple_contacts_identity_sources" => {
            let (own, kinds) = (text(p, 0)?, texts(p, 1)?);
            let ids: BTreeSet<String> = all_sources(read)?
                .into_iter()
                .filter(|s| !s.archived && s.id != own && !kinds.contains(&kind(s)))
                .map(|s| s.id)
                .collect();
            rows(ids.into_iter().map(|id| json!({ "id": id })).collect())
        }
        // The fingerprint of each claim, in claim order.
        "apple_contacts_claim_fingerprints" => rows(
            texts(p, 0)?
                .iter()
                .map(|claim| json!({ "fp": fact_fingerprint(claim) }))
                .collect(),
        ),
        // The source's active facts on the page `$2` (by markdown slug or entity), or unattached with a fingerprint in
        // `$3`, in id order.
        "apple_contacts_person_facts" => {
            let (slug, fps, now) = (text(p, 1)?, texts(p, 2)?, env.now_micros());
            let mut facts: Vec<(u64, Value)> = source_rows(read, &text(p, 0)?)?
                .into_iter()
                .filter(|f| active(f, now))
                .filter_map(|f| {
                    let fp = fact_fingerprint(&f.fact);
                    let on_page = f.source_markdown_slug.as_deref() == Some(slug.as_str())
                        || f.entity_slug.as_deref() == Some(slug.as_str())
                        || (f.entity_slug.is_none() && fps.contains(&fp));
                    on_page.then(|| {
                        (
                            f.id,
                            json!({ "id": f.id, "fact": f.fact, "source": f.source, "fp": fp }),
                        )
                    })
                })
                .collect();
            facts.sort_by_key(|(id, _)| *id);
            rows(facts.into_iter().map(|(_, row)| row).collect())
        }
        // The source's live pages with a contact id key, in slug byte order.
        "apple_contacts_cards" => {
            let mut cards: Vec<PageRecord> = live_pages(read, &text(p, 0)?)?
                .into_iter()
                .filter(|pg| pg.frontmatter.contains_key(CONTACT_ID))
                .collect();
            cards.sort_by(|a, b| a.slug.cmp(&b.slug));
            rows(
                cards
                    .into_iter()
                    .map(|pg| json!({ "id": pg.id, "slug": pg.slug, "frontmatter": Value::Object(pg.frontmatter.into_inner()) }))
                    .collect(),
            )
        }
        // Each card page of the source with every other live `person` page of its identity group in an active source
        // whose kind is not one of `$2`, distinct, by card page, then person source and slug.
        "apple_contacts_card_people" => {
            let (own, kinds) = (text(p, 0)?, texts(p, 1)?);
            let identities = all_records(read)?;
            let sources = all_sources(read)?;
            let admitted = |source: &str| {
                sources
                    .iter()
                    .any(|s| s.id == source && !s.archived && !kinds.contains(&kind(s)))
            };
            // Keyed by (card page, source, slug): distinct, in that order.
            let mut out: BTreeMap<(u64, String, String), Value> = BTreeMap::new();
            for (card, ec) in identities.iter().filter(|(_, r)| r.source_id == own) {
                for (page, _) in identities
                    .iter()
                    .filter(|(page, r)| r.entity_id == ec.entity_id && page != card)
                {
                    let Some(pg) = read_page_by_id(read, *page)? else {
                        continue;
                    };
                    if pg.deleted_at_us.is_some()
                        || pg.page_type != "person"
                        || !admitted(&pg.source_id)
                    {
                        continue;
                    }
                    out.insert(
                        (*card, pg.source_id, pg.slug),
                        Value::Object(pg.frontmatter.into_inner()),
                    );
                }
            }
            rows(
                out.into_iter()
                    .map(|((card, source, slug), fm)| {
                        json!({ "card_page": card, "source_id": source, "slug": slug, "frontmatter": fm })
                    })
                    .collect(),
            )
        }
        // The active facts of the page `$2` in source `$1` that neither an Apple Contacts source nor `$3` wrote, in id
        // order, with the stored trust tier and write origin.
        "apple_contacts_person_page_facts" => {
            let (slug, own, now) = (text(p, 1)?, text(p, 2)?, env.now_micros());
            let mut facts: Vec<FactRecord> = source_rows(read, &text(p, 0)?)?
                .into_iter()
                .filter(|f| active(f, now) && f.entity_slug.as_deref() == Some(slug.as_str()))
                .filter(|f| !f.source.starts_with("apple-contacts:") && f.source != own)
                .collect();
            facts.sort_by_key(|f| f.id);
            rows(
                facts
                    .into_iter()
                    .map(|f| json!({ "fact": f.fact, "trust_tier": f.tier().as_str(), "write_origin": f.write_origin }))
                    .collect(),
            )
        }
        // The live pages with a Google contact id key in active `google` sources, by source then slug (byte order).
        "apple_contacts_google_contacts" => {
            let google: Vec<String> = all_sources(read)?
                .into_iter()
                .filter(|s| {
                    !s.archived
                        && s.config.get("kind").and_then(arrow_text).as_deref() == Some("google")
                })
                .map(|s| s.id)
                .collect();
            let mut pages: Vec<PageRecord> = all_pages(read)?
                .into_iter()
                .filter(|pg| pg.deleted_at_us.is_none() && google.contains(&pg.source_id))
                .filter(|pg| pg.frontmatter.contains_key("google_contact_id"))
                .collect();
            pages.sort_by(|a, b| (&a.source_id, &a.slug).cmp(&(&b.source_id, &b.slug)));
            rows(
                pages
                    .into_iter()
                    .map(|pg| {
                        json!({
                            "source_id": pg.source_id, "slug": pg.slug, "title": pg.title,
                            "frontmatter": Value::Object(pg.frontmatter.into_inner()),
                        })
                    })
                    .collect(),
            )
        }
        _ => return Ok(None),
    }))
}
