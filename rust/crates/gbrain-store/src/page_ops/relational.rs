//! The relational recall arm's page reads (`src/core/engine-sql/relational-reads.ts`): which resolved
//! seed pages the caller's read policy admits, and the title and bounded body prefix of each page the
//! walk reached, and the title seed that names a typed page.
//!
//! Members: readAdmittedPageRefs, readReadableEntityPages, readPageSynopses, readSeedTitleSlugs.
//!
//! Keys: this module adds none. It reads page and source records through `pages.rs` and
//! `sources.rs`, and judges each page by the parent's read scope (`passes_read_scope`).

use super::{PageReadScope, PageRef, passes_read_scope, sources_by_id};
use crate::Store;
use crate::cli_reads::pg_text::pg_lower;
use crate::cli_reads::reads::retired;
use crate::error::Result;
use crate::facts::OwnerOnlyCache;
use crate::generations::needs_rederive::page_marked;
use crate::links::no_nul;
use crate::pages::{PageRecord, all_pages, read_page};
use crate::trust::TrustPolicy;
use serde_json::{Value, json};
use std::collections::HashSet;

/// `ACTIVATION_SERVED_REVISION` of `src/core/search/safe-chunks.ts`.
const ACTIVATION_SERVED_REVISION: &str = "00000000-0000-0000-0000-000000000153";
/// `BOUNDED_PREFIX_BYTES` of `src/core/page-window/bounded-lead.ts`: SQL `left()` counts code points.
const SYNOPSIS_CHARS: usize = 64 * 1024;

/// `servedTextProjectionFilter`: the current projection, or the pre-activation marker.
fn served(page: &PageRecord) -> bool {
    match page.text_projection_revision.as_deref() {
        Some(rev) => rev == page.knowledge_revision || rev == ACTIVATION_SERVED_REVISION,
        None => false,
    }
}

impl Store {
    /// `readAdmittedPageRefs(refs, scope)`: `{ source_id, slug }` for each ref that names a live,
    /// unquarantined page of an unarchived source which the scope admits, in ref order; a ref listed
    /// twice answers twice, as the SQL join on the ref list does. The live filter applies whatever
    /// `scope.live` says, as the SQL statement always sets it.
    pub fn read_admitted_page_refs(
        &self,
        refs: &[PageRef],
        scope: &PageReadScope,
    ) -> Result<Vec<Value>> {
        if refs.is_empty() {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let sources = sources_by_id(&*read)?;
        let trust = TrustPolicy::parse(scope.min_trust.as_deref(), scope.suppress_flagged)?;
        let scope = PageReadScope {
            live: true,
            ..scope.clone()
        };
        let mut owner_only = OwnerOnlyCache::default();
        let mut out = Vec::new();
        for r in refs {
            if let Some(page) = read_page(&*read, &r.source_id, &r.slug)?
                && passes_read_scope(&*read, &page, &scope, &trust, &sources, &mut owner_only)?
            {
                out.push(json!({ "source_id": page.source_id, "slug": page.slug }));
            }
        }
        Ok(out)
    }

    /// `readReadableEntityPages(slugs, scope)`: `{ slug, source_id }` of each live page of any source whose slug is
    /// listed and which the read scope admits (unquarantined, unarchived source, the live filter always applied), by
    /// source then slug (the SQL sets no order). One snapshot answers both the slug match and the admission, as master's
    /// single statement (`listReadableEntityPages`) reads them: a write that commits during the call is either wholly
    /// seen or wholly missed. A bound transaction reads its own writes.
    pub fn read_readable_entity_pages(
        &self,
        slugs: &[String],
        scope: &PageReadScope,
    ) -> Result<Vec<Value>> {
        for slug in slugs {
            no_nul("readReadableEntityPages", &[("slug", slug)])?;
        }
        if slugs.is_empty() {
            return Ok(Vec::new());
        }
        let wanted: HashSet<&str> = slugs.iter().map(String::as_str).collect();
        let read = self.read()?;
        let sources = sources_by_id(&*read)?;
        let trust = TrustPolicy::parse(scope.min_trust.as_deref(), scope.suppress_flagged)?;
        let scope = PageReadScope {
            live: true,
            ..scope.clone()
        };
        // A keyed lookup of each listed slug under each unarchived source: the admission below needs an unarchived
        // source, so no other page can be admitted, and no page outside the list is read.
        let mut pages: Vec<PageRecord> = Vec::new();
        for source in sources.values().filter(|s| !s.archived) {
            for slug in &wanted {
                if let Some(page) = read_page(&*read, &source.id, slug)?
                    && page.deleted_at_us.is_none()
                {
                    pages.push(page);
                }
            }
        }
        pages.sort_by(|a, b| (&a.source_id, &a.slug).cmp(&(&b.source_id, &b.slug)));
        let mut owner_only = OwnerOnlyCache::default();
        let mut out = Vec::new();
        for page in &pages {
            if passes_read_scope(&*read, page, &scope, &trust, &sources, &mut owner_only)? {
                out.push(json!({ "slug": page.slug, "source_id": page.source_id }));
            }
        }
        Ok(out)
    }

    /// `readAdmittedPageDateFields(refs, scope)`: `{ source_id, slug, frontmatter, import_filename }` for each ref
    /// that names a live, unquarantined page of an unarchived source the scope admits (as `readAdmittedPageRefs`), in
    /// ref order; a ref listed twice answers twice. `frontmatter` is the stored object.
    pub fn read_admitted_page_date_fields(
        &self,
        refs: &[PageRef],
        scope: &PageReadScope,
    ) -> Result<Vec<Value>> {
        if refs.is_empty() {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let sources = sources_by_id(&*read)?;
        let trust = TrustPolicy::parse(scope.min_trust.as_deref(), scope.suppress_flagged)?;
        let scope = PageReadScope {
            live: true,
            ..scope.clone()
        };
        let mut owner_only = OwnerOnlyCache::default();
        let mut out = Vec::new();
        for r in refs {
            if let Some(page) = read_page(&*read, &r.source_id, &r.slug)?
                && passes_read_scope(&*read, &page, &scope, &trust, &sources, &mut owner_only)?
            {
                out.push(json!({
                    "source_id": page.source_id,
                    "slug": page.slug,
                    "frontmatter": Value::Object((*page.frontmatter).clone()),
                    "import_filename": page.import_filename,
                }));
            }
        }
        Ok(out)
    }

    /// `readPageDateFieldsByIds(ids)`: `{ id, slug, frontmatter, import_filename }` for each id that names a page
    /// row (a soft-deleted page included: the SQL has no filter), in id order (the SQL sets none).
    pub fn read_page_date_fields_by_ids(&self, ids: &[f64]) -> Result<Vec<Value>> {
        let mut wanted = std::collections::BTreeSet::new();
        for id in ids {
            if id.is_finite() && id.fract() == 0.0 && *id >= 1.0 && *id <= f64::from(i32::MAX) {
                wanted.insert(*id as u64);
            }
        }
        let read = self.read()?;
        let mut out = Vec::new();
        for id in wanted {
            if let Some(page) = crate::pages::read_page_by_id(&*read, id)? {
                out.push(json!({
                    "id": page.id,
                    "slug": page.slug,
                    "frontmatter": Value::Object((*page.frontmatter).clone()),
                    "import_filename": page.import_filename,
                }));
            }
        }
        Ok(out)
    }

    /// `readPageSynopses(refs, scope)`: `{ page_id, slug, source_id, title, type, synopsis }` for each
    /// ref that names a page the scope admits and the search visibility clause shows (live, a served
    /// text projection, an unarchived source, unquarantined, no `pinned_question` key, and the
    /// private-page filter when `scope.exclude_private`), in ref order; a ref listed twice answers
    /// twice. `synopsis` is the first 65536 code points of the body (`compiled_truth`, else the
    /// segmented body's lead), or null.
    pub fn read_page_synopses(
        &self,
        refs: &[PageRef],
        scope: &PageReadScope,
    ) -> Result<Vec<Value>> {
        if refs.is_empty() {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let sources = sources_by_id(&*read)?;
        let trust = TrustPolicy::parse(scope.min_trust.as_deref(), scope.suppress_flagged)?;
        let scope = PageReadScope {
            live: true,
            ..scope.clone()
        };
        let mut owner_only = OwnerOnlyCache::default();
        let mut out = Vec::new();
        for r in refs {
            let Some(page) = read_page(&*read, &r.source_id, &r.slug)? else {
                continue;
            };
            if !served(&page)
                || page.frontmatter.contains_key("pinned_question")
                || !passes_read_scope(&*read, &page, &scope, &trust, &sources, &mut owner_only)?
            {
                continue;
            }
            let body = match page.compiled_truth.as_deref() {
                Some(text) => Some(text.to_string()),
                None => crate::page_body::truth_lead(&*read, page.id)?,
            };
            let synopsis = body.map(|b| match b.char_indices().nth(SYNOPSIS_CHARS) {
                Some((at, _)) => b[..at].to_string(),
                None => b,
            });
            out.push(json!({
                "page_id": page.id,
                "slug": page.slug,
                "source_id": page.source_id,
                "title": page.title,
                "type": page.page_type,
                "synopsis": synopsis,
            }));
        }
        Ok(out)
    }

    /// `readSeedTitleSlugs(sourceId, types, title)`: at most two slugs of live pages of `source_id`
    /// whose type is one of `types`, whose lowered title equals the lowered `title`, and which are
    /// not retired (`retiredPageSql`). The SQL statement sets no order; this answers in page-key
    /// order.
    pub fn read_seed_title_slugs(
        &self,
        source_id: &str,
        types: &[String],
        title: &str,
    ) -> Result<Vec<String>> {
        if types.is_empty() {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let wanted = pg_lower(title);
        let mut slugs = Vec::new();
        for p in all_pages(&*read)? {
            if p.source_id == source_id
                && p.deleted_at_us.is_none()
                && types.contains(&p.page_type)
                && pg_lower(&p.title) == wanted
                && !retired(&p.frontmatter)
                && !page_marked(&*read, p.id)?
            {
                slugs.push(p.slug);
                if slugs.len() == 2 {
                    break;
                }
            }
        }
        Ok(slugs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pages::{PageInput, PutPageOptions};
    use std::cell::Cell;
    use std::rc::Rc;

    fn page(store: &Store, slug: &str) {
        let input: PageInput = serde_json::from_value(json!({
            "type": "person", "title": slug, "compiled_truth": "fixture", "frontmatter": {},
        }))
        .unwrap();
        let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();
        store.put_page(slug, &input, &options).unwrap();
    }

    fn readable(store: &Store, slugs: &[&str]) -> Vec<Value> {
        let slugs: Vec<String> = slugs.iter().map(|s| (*s).to_owned()).collect();
        store
            .read_readable_entity_pages(&slugs, &PageReadScope::default())
            .unwrap()
    }

    /// One transaction, committed before the read's second snapshot if it takes one, replaces readable `people/a`
    /// with readable `people/b`. Every committed state has exactly one of them, so an empty answer mixes two states.
    #[test]
    fn readable_entity_pages_match_and_admit_in_one_snapshot() {
        let store = Rc::new(crate::test_support::store());
        page(&store, "people/a");
        let replace = |store: &Store| {
            let tx = store.begin_transaction(false).unwrap();
            assert!(
                tx.soft_delete_page("people/a", Some("default"))
                    .unwrap()
                    .is_some()
            );
            page(&tx, "people/b");
            tx.commit_transaction().unwrap();
        };
        let writer = Rc::clone(&store);
        let opened = Rc::new(Cell::new(0usize));
        let seen = Rc::clone(&opened);
        crate::BEFORE_SNAPSHOT.with(|h| {
            *h.borrow_mut() = Some((
                0,
                Box::new(move |n| {
                    seen.set(n);
                    if n == 2 {
                        replace(&writer);
                    }
                }),
            ))
        });
        let rows = readable(&store, &["people/a", "people/b"]);
        crate::BEFORE_SNAPSHOT.with(|h| *h.borrow_mut() = None);
        assert_eq!(
            rows,
            vec![json!({ "slug": "people/a", "source_id": "default" })],
            "the slug match and the admission read different states"
        );
        assert_eq!(
            opened.get(),
            1,
            "readReadableEntityPages opened more than one snapshot"
        );
        // The replacement commits afterwards (the hook never reached a second snapshot): the next read sees it whole.
        replace(&store);
        assert_eq!(
            readable(&store, &["people/a", "people/b"]),
            vec![json!({ "slug": "people/b", "source_id": "default" })]
        );
    }

    #[test]
    fn readable_entity_pages_in_a_transaction_read_its_own_writes() {
        let store = crate::test_support::store();
        page(&store, "people/a");
        let tx = store.begin_transaction(false).unwrap();
        page(&tx, "people/c");
        assert!(
            tx.soft_delete_page("people/a", Some("default"))
                .unwrap()
                .is_some()
        );
        assert_eq!(
            readable(&tx, &["people/a", "people/c", "people/none"]),
            vec![json!({ "slug": "people/c", "source_id": "default" })]
        );
        tx.rollback_transaction().unwrap();
        assert_eq!(
            readable(&store, &["people/a", "people/c"]),
            vec![json!({ "slug": "people/a", "source_id": "default" })]
        );
        assert_eq!(readable(&store, &[]), Vec::<Value>::new());
    }
}
