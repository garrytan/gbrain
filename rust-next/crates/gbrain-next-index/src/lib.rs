//! gbrain-next-index: pure-Rust zero-unsafe (#![`forbid(unsafe_code)`]) Block-Max WAND BM25
//! lexical index, streaming external-sort k-way merge `SegmentBuilder`, unified epoch
//! `SnapshotBundle` with bounded seqlock pinning, watermarked compaction, fail-closed ACL &
//! static public-world remote IDF (a11 F1), corrupt-segment recovery (a9 F6), and
//! Markdown/code directory ingestion.

pub mod acl;
pub mod crc32c;
pub mod engine;
pub mod error;
pub mod ingest;
pub mod search;
pub mod segment;
pub mod tokenize;

pub use acl::{LivePageMap, LivePageMeta, QueryAclFilter, is_policy_public_world};
pub use crc32c::{crc32c, crc32c_update};
pub use engine::{
    CompactionMode, CompactionReceipt, CorruptRecoveryPolicy, DEFAULT_COMPACT_BYTES_THRESHOLD,
    DEFAULT_COMPACT_CHUNK_THRESHOLD, DEFAULT_REDB_READ_CACHE_BYTES, INDEX_STATUS_FILE,
    INDEX_STATUS_SCHEMA_VERSION, IndexOptions, IndexStats, IndexStatusError, IndexStatusSnapshot,
    LexicalIndex, MAX_SEQLOCK_RETRIES, SnapshotBundle, TierStatus, current_manifest_path,
    read_index_status, write_index_status_atomic,
};
pub use error::{
    DEFAULT_REBUILD_MAX_RETRIES, DEFAULT_REBUILD_RETRY_AFTER_MS, DEGRADED_INDEX_REBUILDING,
    IndexError, IndexErrorEnvelope,
};
pub use ingest::{
    DEFAULT_INGEST_EXTENSIONS, DEFAULT_MAX_FILE_BYTES, DEFAULT_TARGET_CHUNK_WORDS,
    FailedIngestFile, IngestOptions, IngestReport, ParsedDocument, ProseFactOrigin, ProseFactRow,
    extract_wiki_links, ingest_markdown_dir, ingest_markdown_dir_persisted,
    ingest_markdown_dir_with_batch_hook, parse_document, parse_facts_fence,
    parse_markdown_sections, redact_legacy_forgotten_rows,
};
pub use search::{
    BM25_B, BM25_K1, MatchMode, SearchHit, SearchMeta, SearchMode, SearchRequest, SearchResponse,
    SignalAttribution, bm25_idf, bm25_term_score, scrub_blocked_fact_lines,
};
pub use segment::{
    BlockDirEntry, Bm25Segment, CURRENT_MANIFEST_FILE, CurrentManifest, DEFAULT_RUN_BUDGET_BYTES,
    DOC_PAGE_ENTRIES, DocRecord, FieldCounts, FieldKind, PAGE_CACHE_SHARDS,
    PAGE_CACHE_SLOTS_PER_SHARD, PAGE_CACHE_TOTAL_SLOTS, POSTINGS_BLOCK_DOCS, SEGMENT_MAGIC,
    SEGMENT_VERSION, SegmentBuildOptions, SegmentBuildReceipt, SegmentBuilder, SegmentHeader,
    SegmentIntegrityReport, SlotSummary, TERM_BLOCK_SIZE, TermMeta,
};
pub use tokenize::{
    CACHE_TEXT_GUARD_DICE_THRESHOLD, CJK_DENSITY_THRESHOLD, MAX_TOKEN_BYTES, ParsedQuery,
    bigram_dice, char_bigrams, contains_exact_phrase, count_cjk_aware_words, has_cjk, is_cjk_char,
    is_cjk_dominant, normalize_guard_text, normalize_nfc, parse_query, strip_korean_particle,
    tokenize_query, tokenize_text,
};
