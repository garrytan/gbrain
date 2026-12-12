# Edge-input parity findings (branch rust-engine/parity-edge-inputs)

Each .patch adds the failing case(s) back onto the committed test file test/engine-parity/edge-inputs.test.ts
(`git apply`). The matching .log is the 3-arm run with that patch applied. None of these are fixed or loosened.

1. 01-leading-bom-pglite-drops-it: a value that STARTS with U+FEFF (page title, body, tag, link context) is returned
   without the BOM by PGLite; Postgres and Rust return it unchanged. PGLite is the odd arm (the reference arm, so the
   Rust arm is the one that reports red). Cause: @electric-sql/pglite 0.4.3 decodes result text with a TextDecoder
   (dist/chunk-ACJ7KGEC.js), which drops a leading BOM; the stored bytes are intact (length(title) = 6 in PGLite).
2. 02-lone-surrogate-content-hash-rust: title/body/timeline round trip as U+FFFD on all arms, but `content_hash` differs:
   PGLite = Postgres (the hash covers JSON.stringify's "\ud800" escape; high and low surrogate hash differently),
   Rust = one hash for both (it hashes U+FFFD). Rust: rust/crates/gbrain-store/src/pages.rs:595 `content_hash` (the
   store comment already says it is "not guaranteed byte-identical to the TypeScript digest for odd strings");
   TS: src/core/utils.ts:144 `contentHash`.
3. 03-frontmatter-nan-rust-refuses: putPage with frontmatter `NaN` stores `null` on PGLite and Postgres; Rust refuses
   with "Failed to convert js number to serde_json::Number" (page object crosses napi in
   src/core/rust-engine/store-members/pages.ts:64-73, conversion in rust/crates/gbrain-napi).
   `-0` and integer-like keys ({"10","2","b"}) agree on all three arms (committed cases).
4. 04-getpage-slug-spelling-rust-normalizes-lookup: `getPage(<spelling>)` after `putPage(<spelling>)` returns null on
   PGLite and Postgres for "notes/Edge-Upper", dotted capital I, Kelvin sign and NFD (they match `p.slug=$1` exactly,
   src/core/page-state/snapshot.ts:79-103), but Rust finds the page because it retries with the lowercase/NFC form
   (rust/crates/gbrain-store/src/pages.rs:1584-1600 `read_page_snapshot`). The stored slug is identical on all arms.

Owning part: finding 2 and 4 are in rust/crates/gbrain-store/src/pages.rs. The file is already on master (landed with
the Rust storage engine library PR #9688) and the manifest changes it again in part 5.1a (pages.rs, +43 lines in
docs/handoff/parts-5-9-manifest.md, "5.1a: Rust engine persistence: claims, effects, checkpoints and their callers"),
so part 5.1a owns the fix. Finding 3 is the napi argument conversion of the page object (no part 5-9 row changes
that conversion; it is on master). The attendance fix in link_queries.rs is in no part 5-9 row. Finding 1 is a PGLite
dependency, not a part.

Not a finding (by design, already the suite's convention): getTags lists in the database collation, so Postgres en_US
orders tags differently from PGLite and Rust (src/core/engine-sql/tags.ts:33). The committed case sorts by code units.
