# Part 8 evidence 12: the 11466 port with rulings D1 = A and D2 = A

Code head: vorflux/part8-p11466 at 30ff4ddb98. It sits on 829c63a036 in a straight line (6 commits, 0 merges).
This evidence branch starts at 30ff4ddb98 and adds only this directory. Do not merge it.

## Commits on 829c63a036
- 503d8104f1: red Rust test identity_copy_meta_projects_copy_pointers_and_identity_links.
- b6a517e105: Rust store returns copy-stub pointers and identity links when asked.
- e3b5e0e89b: tests first (owner-identity, 3 master tests + 3 new; exact-identity-copy-meta parity file).
- 50ef216d91: the port (exact-identity.ts byte-equal to master 132233567b; owner.ts differs from master only at the typed member).
- 96fe0e48f1: generator output (structural-suites.tsv +12 rows from test/rust-engine-private-reads.test.ts, the owned miss; adapter digests).
- 30ff4ddb98: D1 + D2.
  - D1: the identity-link read moves to link_queries. Added site: rust/crates/gbrain-store/src/cli_reads/reads.rs:745 -> link_queries::page_identity_links.
    RUST_STORE_CRATE_BOUNDARIES.md: 8,900 -> 8,901 resolved import sites; allowed-direction row 6,419 -> 6,420. No allowlist, baseline or Appendix A edit.
  - D2: test/engine-parity/exact-identity-copy-meta.test.ts added to test/postgres-unit-arms.txt, sorted (LC_ALL=C sort -c passes).

## Results (logs/)
| Check | Result | Log |
|---|---|---|
| store-boundary | rc 0, 556 files, 8901 imports, all on the allowlist | p11466/sb-a.log, gates/store-boundary.log |
| store-boundary edges | 684 lines; cli_reads -> link_queries 7 imports incl. page_identity_links | p11466/edges-a.tsv |
| store-boundary tests | rc 0 | p11466/sbt-a.log, gates/store-boundary-tests.log |
| postgres-lanes | rc 0, 1799 files, 1798 laned, 1 allowlisted | p11466/lanes-a.log, gates/postgres-lanes.log |
| structural-manifest at 829c63a036 (wt-ev11 = ac51aa9b62) | rc 1, stale | p11466/sm-829c.log |
| structural-manifest at 30ff4ddb98 | rc 0 | p11466/sm-head.log |
| regen:all --check | rc 0, 26 fresh | p11466/regen-d1.log |
| Rust cli_reads_ops | 11/0 | p11466/rust-green-a.log |
| Rust mutation: page_identity_links never reads the identity record | red 10/1 | p11466/rust-mut-lq.log |
| Rust mutation (before D1): identity filter always false | red | p11466/rust-mut-links.log |
| 3-arm run, fresh DB gbrain_test_p8_p11466b, addon rebuilt after D1 | 57/0; Rust arm 1 + 11 equal to PGLite, 0 refusals | p11466/parity-3arm-d1.log |
| Revert-red and mutations (fresh DB per step, no hyphens) | all 7 red; all files restored | p11466/red-summary-d1.log, p11466/red-d1/ |
| Gates + full verify (PART5_RULE409_REACHABLE_PRODUCT=1) | all rc 0; verify pass=111 fail=0 skip=1 (check:moved-skills self-skip) | gates/ |
| Census (env -u DATABASE_URL) | 2808 pass, 5 fail: only the 5 inherited 7b reds | p11466/census.log |
| PCE alone, fresh DB gbrain_test_p8_p11466_pce | 20/0 | p11466/pce-alone.log |

Proof steps in red-summary-d1.log:
- r1-member: master's takeOptions list (no includeCopyMeta). Red on the tally test.
- r2-sql: exact-identity.ts at 829c63a036. Red on the parity file and the owner tests, PGLite and Postgres.
- r3-owner: owner.ts at 829c63a036. Red.
- m1-filter: no copy-page filter. Red.
- m2-trunc: overflow guard off. Red, PGLite and Postgres.
- m3-cycle: cycle check skipped. Red, PGLite and Postgres.
- m4-links: identity links not read. Red on aa-cal and zz-cal, PGLite and Postgres.

## Named limits
- ownerIdentity itself still refuses on the Rust arm (executeRaw at owner.ts :85, :119, :132; out of scope). The owner tests run on PGLite and Postgres. The new member runs on all 3 engines through the parity file.
- identity_links jsonb_agg has at most one element: `CONSTRAINT entity_identities_page_uniq UNIQUE (source_id, page_id)` in src/core/schema-migrations/v137-entity-identities.ts:43 (also src/core/pglite-fresh-schema.generated.ts:5544). The Rust store mirrors this with one record per page.

All Postgres runs use pgvector/pgvector:pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).

## Scripts
scripts/pt.sh (3-arm runner), scripts/gates.sh, scripts/p11466-red.sh (revert-red and mutation proofs).
