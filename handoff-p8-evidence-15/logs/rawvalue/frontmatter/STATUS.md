# Ordinary frontmatter preservation follow-up

Test-only commit e0ada0ae0c892aac866b6deba9ef0c603a203f59 on 9ccf784688.

- Three-arm new parity case: before fix 08255464b2, 1 pass / 0 fail; fixed 9ccf784688, 1/0. Baseline uses unchanged frozen number-fix addon p8-bc-fix.node; fixed uses p8-rawvalue-final.node. The new test was copied onto a detached exact baseline tree.
- Native new exact-digit case: baseline 08255464b2, 1/0; fixed 9ccf784688, 1/0.
- Mutation: replace de_page_frontmatter's Exact::with_text(map, &raw) with map.into(), locally only. Fresh native build: 0/1, price field_text becomes 1.5 instead of 1.50. Restore original product source; seed::number_text_tests 15/0, jsonb::plain::tests 2/0. No broken code committed.
- Affected parity files, each a separate Bun process: edge-inputs 40/0 (Rust 40 equal); segmented-body 69/0 (Rust 68 equal, one existing typed refusal). TypeScript rc0. Coverage freshness 11/0.

Native fixture uses real Store::import_relation via existing seed fixture helper, not direct raw KV. It then calls read_page -> write_page -> read_page, which exercises PageRecord ser/de. Assertions check field_text for price 1.50 and big 98765432109876543210, then the exact read_identity_sibling_candidates identity string including both digits.

Product path: src/shadow/seed.ts:282 selects every column as ::text; :438 calls importRelation. Rust seed/core.rs:213 calls exact_object(frontmatter), seed/decode.rs:113 calls Exact::from_pg_text, and seed/core.rs:243 writes PageRecord. jsonb_exact.rs:207-209 retains text. Thus a real Postgres copy/import can supply these digits, though this test starts at the native import boundary rather than a live Postgres copy.

Literal numeric spelling from stored SQL text is checked by a Rust test only. No JS write can produce it, and the parity suite has no raw-seed fixture.

Development losses: initial TS expected object did not normalize a nested -0 (fix-case.log); fixed by normalizing expected JS input as JSON. First mutation script had a failed string-match assertion and therefore did not mutate anything. Next attempt reused a baseline binary through a shared Cargo target: its plain-module filter ran zero tests and its mutant pass is INVALID evidence. Those logs remain, superseded by forced package-clean builds in native-mutant-corrected.log/native-restored-final.log/native-plain-final.log. Final mutant is 0/1 and final plain tests are 2/0. An initial guessed coverage-generator path did not exist; correct generator refreshed three existing counts only.

No review ran. No merge, PR, master change or frozen-branch move.
