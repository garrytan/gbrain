**Four schema migrations and the Rust engine design docs arrive ahead of the Rust engine code. The Rust engine stays off by default, and no default changes.**

### Changed
- Schema migrations v350 to v353 run on the next command that opens a brain (or `gbrain apply-migrations --yes`):
  - v350 adds byte-order (`COLLATE "C"`) slug indexes on `pages` and `persistence_requests`, and v351 adds one on `page_projection_jobs`. Walks that list slugs in byte order no longer read and sort a whole source on a Postgres brain whose collation is a language rule (for example `en_US.utf8`).
  - v352 adds a trigram index over the title and slug of pages that wait for indexing, for the search-coverage count.
  - v353 adds fact fingerprint v3 (see Fixed).
  - Postgres builds the large indexes without a long table lock. Versions 348 and 349 stay unused.
- For contributors: `docs/designs/RUST_ENGINE.md` and the other Rust engine design docs describe the parity-first plan, the schedule and the swap criteria. `docs/designs/RUST_ENGINE_INTERFACES.md` has a registry of every Rust store key tag, and `rust/crates/gbrain-store/tests/keys_registry.rs` fails on a duplicate or unapproved tag. Nothing changes on disk.
- CI: a new advisory workflow, `Rust CLI parity`, builds the Rust addon on Linux and runs `test/rust-cli-parity.serial.test.ts` with the addon required, on pull requests that change `src/**`, `rust/**`, the test or its install inputs. It is not a required check. The `Rust engine` workflow records free disk around the Rust build, builds test binaries without debug info, and has longer job and pool timeouts (55 and 40 minutes).
- The capability-refusal guard also follows a promise that a callback hands back. Seven existing sites it now finds have baseline rows until the Rust engine part that converts them lands.

### Fixed
- A forgotten fact whose text holds an unusual space character (such as U+0085) now stays struck in Markdown export on every engine. Postgres folded whitespace by the database locale, so on `en_US.utf8` such a claim had a different fingerprint than on PGLite, and a withdrawal could miss its fence row. Every engine now folds one explicit whitespace list (migration v353). Withdrawals stored under the old fingerprint keep matching, and no stored hash is rewritten.
- A decide receipt report over a window of 0 hours (or fewer) now answers empty, instead of sometimes counting receipts written in the same moment. The windowed decide reads also sort tied rows in byte order, so PGLite and Postgres answer them in one order.
