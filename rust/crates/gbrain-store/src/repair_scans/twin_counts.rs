//! `listOriginTwinCounts(limit)` (`src/core/engine-sql/repair-page-reads.ts`): per source, how many origins two or more
//! live pages record and how many pages beyond the first those origins hold.
//!
//! The store's guarded writers refuse a second live page of one source recording one `source_path`, but a brain the
//! store was seeded from (a Postgres brain whose `pages_live_origin_key` index was missing or invalid, the case the
//! `origin_twins` check looks for) carries its twins over as they were. Like the scans of `repair_scans.rs`, this reads
//! every page record, so such a brain answers what the SQL engines answer. An empty `source_path` counts as an origin,
//! as the statement's `IS NOT NULL` does.

use std::collections::BTreeMap;

use serde::Serialize;

use crate::Store;
use crate::error::Result;
use crate::kv::KvRead;
use crate::pages::all_pages;

/// One source's twin groups: `groups` origins held by `groups + twins` live pages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OriginTwinCount {
    pub source_id: String,
    pub groups: u64,
    pub twins: u64,
}

/// The rows of the statement, at most `max(1, limit)`, in source byte order.
pub(crate) fn list_origin_twin_counts_in(
    read: &dyn KvRead,
    limit: u64,
) -> Result<Vec<OriginTwinCount>> {
    let mut by_origin: BTreeMap<(String, String), u64> = BTreeMap::new();
    for page in all_pages(read)? {
        if page.deleted_at_us.is_none()
            && let Some(path) = page.source_path
        {
            *by_origin.entry((page.source_id, path)).or_default() += 1;
        }
    }
    let mut by_source: BTreeMap<String, OriginTwinCount> = BTreeMap::new();
    for ((source_id, _), pages) in by_origin.into_iter().filter(|(_, n)| *n > 1) {
        let row = by_source
            .entry(source_id.clone())
            .or_insert_with(|| OriginTwinCount {
                source_id,
                groups: 0,
                twins: 0,
            });
        row.groups += 1;
        row.twins += pages - 1;
    }
    Ok(by_source
        .into_values()
        .take(usize::try_from(limit.max(1)).unwrap_or(usize::MAX))
        .collect())
}

impl Store {
    /// `listOriginTwinCounts(limit)`.
    pub fn list_origin_twin_counts(&self, limit: u64) -> Result<Vec<OriginTwinCount>> {
        list_origin_twin_counts_in(&*self.read()?, limit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pages::{PageInput, PutPageOptions, read_page, write_page};
    /// The default source id (`sources::DEFAULT_SOURCE`), spelled out so this test takes nothing from another domain.
    const DEFAULT_SOURCE: &str = "default";

    fn put(store: &Store, source: Option<&str>, slug: &str, path: &str) {
        let input = PageInput {
            page_type: "note".into(),
            title: slug.into(),
            compiled_truth: "body".into(),
            source_path: Some(path.into()),
            ..PageInput::default()
        };
        let options = PutPageOptions {
            source_id: source.map(String::from),
            ..PutPageOptions::default()
        };
        store.put_page(slug, &input, &options).unwrap();
    }

    /// Re-records `slug`'s origin as `path`, the way a seed copies a row: with no check for a page that holds it.
    fn seed_origin(store: &Store, source: &str, slug: &str, path: &str) {
        let mut page = read_page(&*store.read().unwrap(), source, slug)
            .unwrap()
            .unwrap();
        page.source_path = Some(path.into());
        store.write(|tx| write_page(tx, &page)).unwrap();
    }

    fn rows(store: &Store, limit: u64) -> Vec<(String, u64, u64)> {
        store
            .list_origin_twin_counts(limit)
            .unwrap()
            .into_iter()
            .map(|r| (r.source_id, r.groups, r.twins))
            .collect()
    }

    fn open_two_sources() -> Store {
        let store = crate::test_support::store();
        for id in ["beta", "alpha"] {
            store
                .upsert_source(&serde_json::from_value(serde_json::json!({ "id": id })).unwrap())
                .unwrap();
        }
        store
    }

    #[test]
    fn a_brain_with_no_shared_origin_has_no_twin() {
        let store = open_two_sources();
        put(&store, None, "a", "a.md");
        put(&store, None, "b", "b.md");
        assert!(rows(&store, 10).is_empty());
    }

    #[test]
    fn twins_are_counted_per_source_in_byte_order() {
        let store = open_two_sources();
        // default: x.md held by three pages and y.md by two (2 groups, 3 twins); one lone page.
        for (slug, path) in [
            ("d1", "d1.md"),
            ("d2", "d2.md"),
            ("d3", "d3.md"),
            ("d4", "d4.md"),
            ("d5", "d5.md"),
            ("d6", "d6.md"),
        ] {
            put(&store, None, slug, path);
        }
        for slug in ["d1", "d2", "d3"] {
            seed_origin(&store, DEFAULT_SOURCE, slug, "x.md");
        }
        for slug in ["d4", "d5"] {
            seed_origin(&store, DEFAULT_SOURCE, slug, "y.md");
        }
        // beta: one pair; alpha: a pair of its own, and a path the default source also records.
        for (source, slug, path) in [
            ("beta", "b1", "b1.md"),
            ("beta", "b2", "b2.md"),
            ("alpha", "a1", "a1.md"),
            ("alpha", "a2", "a2.md"),
        ] {
            put(&store, Some(source), slug, path);
        }
        seed_origin(&store, "beta", "b2", "b1.md");
        seed_origin(&store, "alpha", "a2", "x.md");
        seed_origin(&store, "alpha", "a1", "x.md");
        assert_eq!(
            rows(&store, 10),
            vec![
                ("alpha".to_owned(), 1, 1),
                ("beta".to_owned(), 1, 1),
                ("default".to_owned(), 2, 3),
            ]
        );
    }

    #[test]
    fn a_deleted_page_and_an_empty_origin_follow_the_statement() {
        let store = open_two_sources();
        for slug in ["a", "b", "c", "d"] {
            put(&store, None, slug, &format!("{slug}.md"));
        }
        seed_origin(&store, DEFAULT_SOURCE, "b", "a.md");
        store.soft_delete_page("b", None).unwrap();
        assert!(
            rows(&store, 10).is_empty(),
            "a soft-deleted page holds no origin"
        );
        seed_origin(&store, DEFAULT_SOURCE, "c", "");
        seed_origin(&store, DEFAULT_SOURCE, "d", "");
        assert_eq!(rows(&store, 10), vec![("default".to_owned(), 1, 1)]);
    }

    #[test]
    fn the_limit_caps_the_sources_and_is_at_least_one() {
        let store = open_two_sources();
        for (source, slug, path) in [
            ("beta", "b1", "b1.md"),
            ("beta", "b2", "b2.md"),
            ("alpha", "a1", "a1.md"),
            ("alpha", "a2", "a2.md"),
        ] {
            put(&store, Some(source), slug, path);
        }
        seed_origin(&store, "beta", "b2", "b1.md");
        seed_origin(&store, "alpha", "a2", "a1.md");
        assert_eq!(rows(&store, 1), vec![("alpha".to_owned(), 1, 1)]);
        assert_eq!(rows(&store, 0), vec![("alpha".to_owned(), 1, 1)]);
        assert_eq!(rows(&store, 5).len(), 2);
    }
}
