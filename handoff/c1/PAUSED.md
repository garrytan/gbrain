# C1 carry: PAUSED by lead (EMBER-c1-168, 2026-12-15 07:42 PST)

Broad Rust v1 parity work is paused. Nothing is lost. Start no new slice until the lead resumes C1.

## Heads (checked with git ls-remote on 2026-12-15)
- vorflux/c1-carry = a1bbe966f30f4f33e35ebe58a610b130bce173bd (site 3, accepted by EMBER-c1-167). Do not push to it.
- vorflux/c1-carry-r16-paused-wip = f38422d3b5580a106ebda1e7dad8463cc41739e2 (item b, not reviewed by Ember). It fast-forwards from carry.
- master 90bbfb930e, main 31dafce26a, journal origin/vorflux/c1-journal eb618840dd (read only).

## Item b state (EMBER-c1-167 C), on the paused-wip branch
- 76f2e8bfad: 7 named lanes in .github/workflows/rust-addon-required.yml (after setup-migration-rust):
  doctor-check-vocabulary all:4, fresh-rust-capabilities all:6, fresh-rust-doctor all:3, fresh-rust-put-page-guard all:3,
  refused-write-leaves-no-writer all:49 (with $pg; 49 counts the Postgres arm), fresh-rust-mcp-lineage all:5, serve-vector-refusal all:2.
  Each lane passed through scripts/ci-rust-addon-lane-verdict.ts locally with the addon (artifacts/r16-itemb/*.log).
- serve-vector-refusal (:185) re-pinned to PGLite's answer: the query reply is byte-identical on PGLite and Rust
  (artifacts/r16-itemb/serve-pglite.json, serve-rust.json). 2 pass / 0 fail.
- fresh-rust-mcp-lineage (:141) re-pinned to PGLite's search answer, with a new PGLite case.
  f38422d3b5 fixes outside-voice finding 1: dispatch now runs under the fixture's GBRAIN_HOME, so the answer no longer
  depends on the tester's brain. The pin is now degraded [projection_pending, safe_index_pending], the same on stdio and
  HTTP (artifacts/r16-itemb/lineage-search-pglite.json). 5/0 with the addon, and 5/0 with a foreign GBRAIN_HOME and a fake key.
- Gates on f38422d3b5 (artifacts/r16-itemb/final2-partial.out): regen, digests, coverage, module-size, function-size,
  silent-read-catches, engine-sql x3, page-body, postgres-lanes, unit, typecheck, rust arm and pglite arm all rc=0.
  NOT RUN (killed at the pause): pg17 and pg16 arms, census, Rule409, page-purge.
- Open, deferred (Low, test only): outside-voice pass 2 says openFreshBrain still leaks the temp dir if init itself fails
  (move the try to right after mkdtempSync).
- Known and not pinned: row 2b recall divergence (carry ops/facts.ts:438 `!lacksRawSql` gate; Rust gives facts_order
  newest and no facts_degraded, PGLite gives relevance plus keyword_only_embedding_disabled).

## Site 3 privacy answer
Site 3 does not touch private-page filtering. It changes only the trust partition (activationVerdicts) that runs after
the facts read. The filter that decides whose hot-memory facts show is listFactsSince with visibility and excludePrivate
(resolveExcludePrivatePages, privateProvenanceFilterUnderPolicy) in facts/meta-hook.ts selectRankedHotFacts. On Rust the
store applies the same filter or refuses with engine_capability_missing; test/engine-parity/facts.test.ts "excludePrivate
hides facts ..." passes on the Rust arm (35/0).
Privacy line for Garry: "On a Rust brain, hot memory hides private facts the same way a PGLite brain does."

## gstack status
- Installed per EMBER-c1-167 (gstack 00a8d7d38, VERSION 1.111.7.0; VORFLUX_INSTALL: ok).
- gstack-pregate --only secrets: pass (137 added lines clean in 3 files) on 76f2e8bfad.
- Second-model review (vorflux-gpt-review.sh ok; codex-cli gpt-6.3-astra): pass 1 on 76f2e8bfad found 1 blocking
  (fixed in f38422d3b5) and 1 low (fixed); pass 2 on the fix found 1 low (deferred above), blocking 0.
- Native adversarial review (gstack brief, Claude): NO FINDINGS, tests in summary mode only.
- No PR opened. No ship receipt (no /ship run, as instructed).

## Local disk only (not pushed)
- /var/tmp/c1/wt addon build (sha256 986c8f76...) and target dirs; Postgres arms pg17 :55432 and pg16 :55433 (stopped at pause).
