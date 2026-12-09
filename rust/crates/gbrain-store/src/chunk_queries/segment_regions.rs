//! `readSegmentRegions(hits)`: where each search hit on a segmented page starts in that page's
//! body, so search dedup can keep far-apart passages of one large page (`segmentRegions`,
//! `src/core/search/dedup.ts`).
//!
//! The SQL engines answer the same rows with one statement under the keyword statement bound:
//! `content_chunks` joined to a `body_storage = 'segmented'` page and its live
//! `page_body_manifest` row, filtered by `chunkVisibleFilter` (the served text projection and the
//! chunk's body generation at or below the page's). Here the page's segment view is the live
//! manifest: it keeps the `byte_start` of each live occurrence at the page's body generation.
//!
//! The keyed chunk-id index finds each hit's page, so the read opens only the pages holding the
//! requested chunks instead of every chunk in the brain. An inline chunk, a chunk of a page that
//! is not segmented or not served, and a chunk of an occurrence with no live offset have no row;
//! the caller then keeps that hit under the inline rule.

use super::sealed;
use crate::Store;
use crate::chunks::{read_chunks, read_segment_view, segmented};
use crate::error::Result;
use crate::keyed_index::pages_holding_chunks;
use crate::pages::{PageRecord, read_page_by_id};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

/// `ACTIVATION_SERVED_REVISION` (`src/core/search/safe-chunks.ts`).
const ACTIVATION_SERVED_REVISION: &str = "00000000-0000-0000-0000-000000000153";

/// One search hit. `page_id` is legacy caller metadata; the chunk row is authoritative.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SegmentHit {
    #[serde(default)]
    pub page_id: Option<u64>,
    pub chunk_id: u64,
}

/// `servedTextProjectionFilter`: the current projection, or the v153 activation marker.
fn served(page: &PageRecord) -> bool {
    sealed(page) || page.text_projection_revision.as_deref() == Some(ACTIVATION_SERVED_REVISION)
}

impl Store {
    /// `readSegmentRegions(hits)`: `[{ chunk_id, byte_start }]` in chunk id order, one row per hit
    /// chunk of a served segmented page whose occurrence has a live offset.
    pub fn read_segment_regions(&self, hits: &[SegmentHit]) -> Result<Vec<Value>> {
        let wanted: HashSet<u64> = hits.iter().map(|hit| hit.chunk_id).collect();
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let mut rows: BTreeMap<u64, u64> = BTreeMap::new();
        for page_id in pages_holding_chunks(&*read, &wanted)? {
            let Some(page) = read_page_by_id(&*read, page_id)? else {
                continue;
            };
            if !segmented(&page) || !served(&page) {
                continue;
            }
            let view = read_segment_view(&*read, page_id)?;
            for chunk in read_chunks(&*read, page_id)? {
                if !wanted.contains(&chunk.id) || !chunk.visible_at(view.generation) {
                    continue;
                }
                let Some(place) = chunk.segment else {
                    continue;
                };
                if let Some(&byte_start) = view.offsets.get(&place.occurrence_id) {
                    rows.insert(chunk.id, byte_start);
                }
            }
        }
        Ok(rows
            .into_iter()
            .map(|(chunk_id, byte_start)| json!({ "chunk_id": chunk_id, "byte_start": byte_start }))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chunks::{
        ChunkInput, SegmentChunkInput, append_segment_chunks, publish_segment_chunks,
    };
    use crate::page_body::{SegmentedPageMeta, ShellOptions};
    use crate::pages::write_page;

    fn segmented_chunk() -> (Store, u64) {
        let store = crate::test_support::store();
        let page_id = store
            .create_segmented_page_shell(
                "notes/segments",
                &SegmentedPageMeta {
                    page_type: Some("note".into()),
                    title: "Segments".into(),
                    ..Default::default()
                },
                &ShellOptions {
                    source_id: Some("default".into()),
                },
            )
            .unwrap()["id"]
            .as_u64()
            .unwrap();
        store
            .write(|tx| {
                append_segment_chunks(
                    tx,
                    page_id,
                    1,
                    &[SegmentChunkInput {
                        chunk: ChunkInput {
                            chunk_text: "segment".into(),
                            ..Default::default()
                        },
                        occurrence_id: 1,
                        raw_byte_end: 7,
                        ..Default::default()
                    }],
                    0,
                )
            })
            .unwrap();
        store
            .write(|tx| publish_segment_chunks(tx, page_id, 1, [(1, 13)].into()))
            .unwrap();
        store
            .write(|tx| {
                let mut page = read_page_by_id(&*tx, page_id)?.unwrap();
                page.text_projection_revision = Some(page.knowledge_revision.clone());
                write_page(tx, &page)
            })
            .unwrap();
        let chunk_id = read_chunks(&*store.read().unwrap(), page_id).unwrap()[0].id;
        (store, chunk_id)
    }

    #[test]
    fn segment_regions_derive_the_page_from_each_chunk_id() {
        let (store, chunk_id) = segmented_chunk();
        let expected = vec![json!({ "chunk_id": chunk_id, "byte_start": 13 })];
        let missing: SegmentHit = serde_json::from_value(json!({ "chunkId": chunk_id })).unwrap();
        for hit in [
            SegmentHit {
                page_id: Some(0),
                chunk_id,
            },
            missing,
            SegmentHit {
                page_id: Some(999_999),
                chunk_id,
            },
        ] {
            assert_eq!(store.read_segment_regions(&[hit]).unwrap(), expected);
        }
    }
}
