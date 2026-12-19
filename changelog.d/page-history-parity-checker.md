**Added an independent stateful reference model and multi-engine parity suite for page revisions and soft-delete lifecycles.**

### Added
- **Independent page-history parity checker** — Added a zero-import deterministic reference model (`test/engine-parity/page-history-model.ts`) and 10-case parity test file (`test/engine-parity/page-history.test.ts`, running 21 tests across engine arms) exercising `putPage`, `readPageSnapshot`, `getPage`, `listPages`, `softDeletePage`, `restorePage`, and `deletePage` across PGLite, Postgres, and the Rust addon. Registered the suite in `test/postgres-unit-arms.txt` and updated `test/engine-parity/coverage.tsv` to verify symbolic revision change and stale `revision_conflict` stability, soft-delete and restore visibility, and planted-fault detection.
