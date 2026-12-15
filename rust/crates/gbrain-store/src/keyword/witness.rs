//! `searchKeywordPages(query, opts, { witness })` and `{ matchTexts }`: the reads of the hidden
//! citation witness (search/evidence.ts), as `buildKeywordWitnessStatement` and
//! `buildKeywordTextMatchStatement` (search/keyword-witness-statement.ts) write them.
//!
//! - `witness` with arm `text`: `{ chunk_id, chunk_index, chunk_source, chunk_text }` for each chunk of one page that the
//!   strict keyword statement admits and whose search vector matches `websearch_to_tsquery(query)`,
//!   under the read's filters and the visible-chunk rule, ascending by chunk id.
//! - `witness` with arm `handle`: at most one `{ chunk_id }` when a slug handle of the query names
//!   the page's slug basename and one of its chunks passes the same filters (no text match).
//! - `matchTexts`: one `{ score }` row per text, in order, 1 when
//!   `to_tsvector(gbrain_fts_input(text)) @@ websearch_to_tsquery(gbrain_fts_input(query))`, else 0.
//!
//! A CJK query (`cjkTerms`) is refused: the TypeScript member refuses it first.

use serde::Deserialize;
use serde_json::{Value, json};

use super::filters::{KeywordOptions, PageFilter, readable_chunk_vector};
use super::index::basename;
use super::tsearch::{fts_input, to_tsvector, ts_matches, websearch_to_tsquery, with_query_stack};
use super::walk::Admit;
use crate::Store;
use crate::chunks::{read_chunks, read_segment_view};
use crate::error::{Result, StoreError};
use crate::pages::read_page_by_id;

/// The page whose chunks the witness reads, and which arm of the strict statement.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeywordWitness {
    /// The page id (N-API passes numbers as doubles).
    pub page_id: f64,
    /// `text` or `handle`.
    pub arm: String,
}

impl Store {
    /// The witness rows of one page (see the module comment).
    pub(super) fn keyword_witness(
        &self,
        query: &str,
        options: &KeywordOptions,
        witness: &KeywordWitness,
    ) -> Result<Vec<Value>> {
        if options.cjk_terms.is_some() {
            return Err(StoreError::invalid(
                "a keyword witness does not take CJK terms".to_string(),
            ));
        }
        let text = match witness.arm.as_str() {
            "text" => true,
            "handle" => false,
            other => {
                return Err(StoreError::invalid(format!(
                    "unknown keyword witness arm \"{other}\""
                )));
            }
        };
        if !witness.page_id.is_finite() || witness.page_id.fract() != 0.0 {
            return Err(StoreError::invalid(format!(
                "invalid input syntax for type bigint: \"{}\"",
                witness.page_id
            )));
        }
        if query.trim().is_empty() || witness.page_id < 1.0 {
            return Ok(Vec::new());
        }
        let page_id = witness.page_id as u64;
        let tsq = websearch_to_tsquery(query)?;
        with_query_stack(tsq.items.len(), || {
            let read = self.read()?;
            let Some(page) = read_page_by_id(&*read, page_id)? else {
                return Ok(Vec::new());
            };
            if !text && !options.handles.iter().any(|h| h == basename(&page.slug)) {
                return Ok(Vec::new());
            }
            let mut filter = PageFilter::new(options)?;
            let mut admit = Admit {
                filter: Some(&mut filter),
                text_only: true,
                basenames: None,
            };
            if !admit.page(&*read, &page)? {
                return Ok(Vec::new());
            }
            let generation = read_segment_view(&*read, page.id)?.generation;
            let mut chunks: Vec<_> = read_chunks(&*read, page.id)?
                .into_iter()
                .filter(|c| admit.chunk(c, generation))
                .collect();
            chunks.sort_by_key(|c| c.id);
            if !text {
                return Ok(chunks
                    .first()
                    .map(|c| vec![json!({ "chunk_id": c.id })])
                    .unwrap_or_default());
            }
            Ok(chunks
                .into_iter()
                .filter(|c| readable_chunk_vector(c).is_some_and(|v| ts_matches(&v, &tsq)))
                .map(|c| {
                    json!({
                        "chunk_id": c.id,
                        "chunk_index": c.chunk_index,
                        "chunk_source": c.chunk_source,
                        "chunk_text": c.chunk_text
                    })
                })
                .collect())
        })
    }

    /// One `{ score }` row per text: whether it satisfies `query` (see the module comment).
    pub(super) fn keyword_match_texts(
        &self,
        query: &str,
        options: &KeywordOptions,
        texts: &[String],
    ) -> Result<Vec<Value>> {
        if options.cjk_terms.is_some() {
            return Err(StoreError::invalid(
                "keyword match texts do not take CJK terms".to_string(),
            ));
        }
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let tsq = websearch_to_tsquery(&fts_input(query))?;
        with_query_stack(tsq.items.len(), || {
            texts
                .iter()
                .map(|text| {
                    let matched = ts_matches(&to_tsvector(&fts_input(text))?, &tsq);
                    Ok(json!({ "score": i32::from(matched) }))
                })
                .collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(store: &Store, slug: &str, body: &str) -> u64 {
        let input: crate::pages::PageInput = serde_json::from_value(json!({
            "type": "note", "title": slug, "compiled_truth": body, "timeline": "",
        }))
        .unwrap();
        store
            .put_page(slug, &input, &crate::pages::PutPageOptions::default())
            .unwrap();
        let rows = store
            .search_keyword_pages(body, &opts(json!({ "handles": [] })))
            .unwrap();
        rows.iter()
            .find(|r| r["slug"] == slug)
            .and_then(|r| r["page_id"].as_u64())
            .expect("page id")
    }

    fn opts(v: Value) -> KeywordOptions {
        serde_json::from_value(v).unwrap()
    }

    fn witness(store: &Store, query: &str, options: Value) -> Result<Vec<Value>> {
        store.search_keyword_pages(query, &opts(options))
    }

    #[test]
    fn the_text_arm_returns_the_matching_chunks_of_one_page() {
        let store = crate::test_support::store();
        let one = put(&store, "notes/one", "red apple");
        put(&store, "notes/two", "red apple pie");
        let rows = witness(
            &store,
            "apple",
            json!({ "witness": { "pageId": one, "arm": "text" } }),
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["chunk_text"], "red apple");
        // The chunk's place in its page travels with it, so a row shown by this chunk names it.
        assert_eq!(rows[0]["chunk_index"], 0);
        assert_eq!(rows[0]["chunk_source"], "compiled_truth");
        assert!(
            witness(
                &store,
                "pear",
                json!({ "witness": { "pageId": one, "arm": "text" } })
            )
            .unwrap()
            .is_empty()
        );
        // The page filters still apply: a type the page does not have admits nothing.
        let typed = json!({ "type": "person", "witness": { "pageId": one, "arm": "text" } });
        assert!(witness(&store, "apple", typed).unwrap().is_empty());
    }

    #[test]
    fn the_handle_arm_needs_a_handle_naming_the_page() {
        let store = crate::test_support::store();
        let id = put(&store, "people/alice-example", "an unrelated body");
        let arm = json!({ "pageId": id, "arm": "handle" });
        let named = witness(
            &store,
            "alice-example",
            json!({ "handles": ["alice-example"], "witness": arm }),
        )
        .unwrap();
        assert_eq!(named.len(), 1);
        assert!(named[0]["chunk_id"].as_u64().is_some());
        assert!(
            witness(
                &store,
                "alice-example",
                json!({ "handles": ["bob-example"], "witness": arm })
            )
            .unwrap()
            .is_empty()
        );
    }

    #[test]
    fn match_texts_scores_each_text_in_order() {
        let store = crate::test_support::store();
        let rows = witness(
            &store,
            "alpha",
            json!({ "matchTexts": ["public alpha", "public beta", ""] }),
        )
        .unwrap();
        assert_eq!(
            rows,
            vec![
                json!({ "score": 1 }),
                json!({ "score": 0 }),
                json!({ "score": 0 })
            ]
        );
        let rows = witness(
            &store,
            "alpha -beta",
            json!({ "matchTexts": ["alpha gamma", "alpha beta"] }),
        )
        .unwrap();
        assert_eq!(rows, vec![json!({ "score": 1 }), json!({ "score": 0 })]);
    }

    #[test]
    fn the_witness_refuses_a_bad_arm_a_fractional_page_and_cjk_terms() {
        let store = crate::test_support::store();
        assert!(
            witness(
                &store,
                "alpha",
                json!({ "witness": { "pageId": 1, "arm": "other" } })
            )
            .is_err()
        );
        assert!(
            witness(
                &store,
                "alpha",
                json!({ "witness": { "pageId": 1.5, "arm": "text" } })
            )
            .is_err()
        );
        for arm in ["text", "handle"] {
            assert!(
                witness(
                    &store,
                    "alpha",
                    json!({ "witness": { "pageId": 42, "arm": arm } })
                )
                .unwrap()
                .is_empty()
            );
        }
        let cjk = json!({ "cjkTerms": [], "witness": { "pageId": 1, "arm": "text" } });
        assert!(witness(&store, "alpha", cjk).is_err());
        assert!(
            witness(
                &store,
                "alpha",
                json!({ "cjkTerms": [], "matchTexts": ["alpha"] })
            )
            .is_err()
        );
    }
}
