//! `searchKeywordPages(query, opts, { readable })`: `buildKeywordReadableScoreStatement`
//! (search/keyword-statement.ts), the keyword score of given chunk ids over given texts.
//!
//! The SQL statement joins `unnest(chunk_ids, texts)` to `content_chunks`, `pages` and `sources`
//! with no filter, and scores each pair `((ts_rank(v, q) * phrase) * factor)::float8`, where `v`
//! is the chunk's `search_vector` rebuilt with the given text in place of `chunk_text` (doc comment
//! and qualified symbol name at weight A, the text at weight B), `phrase` is 2 when `keywordPhrase`
//! is on and `v` matches `phraseto_tsquery($q)`, else 1, and `factor` is the page's source factor.
//! With `handles` (the query's slug handles, sent only for the rows of the pages statement), a chunk of a page whose slug
//! basename is one of them scores `((1 + ts_rank(v, q) * phrase) * factor)::float8`, as the pages statement's handle arm does.
//! A pair whose chunk id names no stored chunk has no row; the rows carry only `chunk_id` and
//! `score`, one per pair, in the pairs' order (SQL gives no order; the caller keys by chunk id).

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::{Value, json};

use super::filters::{KeywordOptions, chunk_vector, source_factor};
use super::index::basename;
use super::rank::ts_rank;
use super::tsearch::{phraseto_tsquery, ts_matches, websearch_to_tsquery, with_query_stack};
use crate::Store;
use crate::chunks::{ChunkRecord, read_chunks};
use crate::error::{Result, StoreError};
use crate::pages::{PageRecord, read_page_by_id};

/// `KEYWORD_PHRASE_FACTOR` (search/sql-ranking.ts).
const KEYWORD_PHRASE_FACTOR: f64 = 2.0;

/// The chunk ids and the texts to score them over, pairwise.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadableTexts {
    pub chunk_ids: Vec<u64>,
    pub texts: Vec<String>,
}

impl Store {
    /// The `{ chunk_id, score }` rows of `readable` under `query` (see the module comment).
    pub(super) fn readable_scores(
        &self,
        query: &str,
        options: &KeywordOptions,
        readable: &ReadableTexts,
    ) -> Result<Vec<Value>> {
        if readable.chunk_ids.len() != readable.texts.len() {
            return Err(StoreError::invalid(
                "readable chunk ids and texts differ in length".to_string(),
            ));
        }
        // JavaScript's trim, as the SQL statement's emptiness check: U+0085 is not trimmed (it builds a statement that
        // matches nothing and scores 0), U+FEFF is.
        if query
            .trim_matches(crate::facts::privacy::EDGE_SPACE)
            .is_empty()
            || readable.chunk_ids.is_empty()
        {
            return Ok(Vec::new());
        }
        let tsq = websearch_to_tsquery(query)?;
        let phrase = if options.phrase {
            Some(phraseto_tsquery(query)?)
        } else {
            None
        };
        let items = tsq
            .items
            .len()
            .max(phrase.as_ref().map_or(0, |p| p.items.len()));
        with_query_stack(items, || {
            let read = self.read()?;
            let wanted: HashSet<u64> = readable.chunk_ids.iter().copied().collect();
            let mut found: HashMap<u64, (ChunkRecord, f64, bool)> = HashMap::new();
            for page_id in crate::keyed_index::pages_holding_chunks(&*read, &wanted)? {
                let Some(page): Option<PageRecord> = read_page_by_id(&*read, page_id)? else {
                    continue;
                };
                let factor = source_factor(&page, &options.boosts);
                let handle = options.handles.iter().any(|h| h == basename(&page.slug));
                for chunk in read_chunks(&*read, page.id)? {
                    if wanted.contains(&chunk.id) {
                        found.insert(chunk.id, (chunk, factor, handle));
                    }
                }
            }
            let mut rows = Vec::new();
            for (id, text) in readable.chunk_ids.iter().zip(&readable.texts) {
                let Some((chunk, factor, handles)) = found.get(id) else {
                    continue;
                };
                let vector = chunk_vector(&ChunkRecord {
                    chunk_text: text.clone(),
                    ..chunk.clone()
                })?;
                let phrase = match &phrase {
                    Some(p) if ts_matches(&vector, p) => KEYWORD_PHRASE_FACTOR,
                    _ => 1.0,
                };
                let rank = f64::from(ts_rank(&vector, &tsq)) * phrase;
                let score = if *handles {
                    (1.0 + rank) * factor
                } else {
                    rank * factor
                };
                rows.push(json!({ "chunk_id": id, "score": score }));
            }
            Ok(rows)
        })
    }
}
