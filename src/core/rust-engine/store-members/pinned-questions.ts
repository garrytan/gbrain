/**
 * The pinned-question members (BrainEngine insertPinnedQuestion, readPinnedQuestion, listPinnedQuestions; SQL in
 * engine-sql/pinned-questions.ts), served from the store's pin records (rust/crates/gbrain-store/src/jobs/pinned_questions.rs,
 * rust/docs/store/pinned-questions.md). The pin's state changes, refresh lease and answer publish stay raw SQL, so they
 * refuse on a Rust brain.
 */
