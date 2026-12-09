/**
 * The pinned-question reads the store serves (src/core/engine-sql/question-reads.ts): the evidence facts of a refresh,
 * and whether new facts arrived since an answer's watermark
 * (rust/crates/gbrain-store/src/question_reads.rs, rust/docs/store/question-reads.md). The other question reads return
 * or compare `pages.generation` or read the pin records, which the store does not keep yet; the engine refuses them by
 * name (rust-engine/question-stops.ts).
 *
 * Export only BrainEngine members from this file (index.ts spreads the whole module into STORE_MEMBERS).
 */




/** `valid_from` comes back from PGLite and Postgres as a `Date`. */
