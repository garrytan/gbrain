CHECKPOINT EMBER-p9r3 R (B1) and MIG-06 attach race

TL;DR: R restores master's order for all three callers. The attach race now returns the typed refusal. Part9 is pushed at 85e94d0649. All 11 gates and the 16-file three-arm list pass. The sweep has the same six red files; census has the same five pre-existing failures.
We learned the three caller statements can preserve Postgres order without changing Rust's byte order. You should take this checkpoint and start only the reviews you authorize. No PR, /ship, or new review started.

Scope and commits:
- R: 33 files = 25 hand-written source/doc/test/registry inputs plus 8 generated outputs. The first implementation had 30 files; three missing generated outputs raised this to 33. Your EMBER-p9r3-R-gen-1 accepts this. No Rust crate change and no raw-sql row added.
- MIG-06: 2 source files plus 1 regression-test file, separate from R.
- Landed by cherry-pick -x: 63539f12f1 (race red), 2b91d3cdc0 (race fix), 59058b0a33 (R red), e0ac6b83c7 (R fix), 85e94d0649 (generated outputs).
- Source work commits: a2b9f6f51a / f6fc83d7b0 (race); fcdff363ce / b33aeef040 / 67a128f75f (R).

Master statements, quoted next to their source lines (master 1cbb948a85):
1. access-serves.ts:145 -> engine-sql/access-setup.ts SERVES_UNBOUND_TOKEN_NAMES_SQL:
   `SELECT DISTINCT name FROM access_tokens WHERE revoked_at IS NULL AND member_id IS NULL ORDER BY name`
2. quarantine.ts:215 -> existing part8 engine-sql/part7b-71b.ts statement, reused through listSlugHolderSourceIds (no new member for this caller):
   `SELECT source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL ORDER BY source_id`
3. persistence/refusal-breaker.ts:69-73 -> engine-sql/doctor-persistence.ts SUPPRESSED_WRITES_SQL:
```sql
SELECT slug,error_code,
      count(*)::text AS refusals,(array_agg(request_id::text ORDER BY sequence DESC))[1] AS last_request_id,(array_agg(error_detail->>'origin' ORDER BY sequence DESC))[1] AS cause
    FROM persistence_requests WHERE source_id=$1 AND intent IS NOT NULL AND NOT compacted AND operation='submit_job' AND state IN ('failed','conflict')
      AND error_code IS NOT NULL AND completed_at > now()-($2::double precision*interval '1 hour')
    GROUP BY slug,digest,error_code HAVING count(*) >= $3 ORDER BY slug LIMIT $4
```
All three SQL texts are byte-identical to master; quarantine changes only the TypeScript quote delimiter. Static pins compare the entire literals. Master's COLLATE "C" members listUnboundTokenNames, listLiveSlugSourceIds, and listRefusalBreakerRows stay unchanged. Rust's new adapters call the existing byte-order store methods. All three lists appear in COLLATION_SITES and RUST_ENGINE_INTERFACES.md "Text order". UNCHANGED_SITE_COUNT stays 41, not re-audited.

Test-first evidence:
- R on non-C Postgres: red at b807f85ab3 with the new tests, 33 pass / 6 fail. Four caller-order/limit cases fail on Postgres; two static statement pins fail. Green: 12 related files, 130 pass / 0 fail on PGLite and Postgres, with Rust arm enabled. Revert-red: 33 pass / 6 fail, same cases.
- MIG-06 attach after gate, before fence install: red 16/1, green 17/0, revert-red 16/1. fencePrimary supplies partitionLayoutRefusal to installFenceTriggers, so the install-time detection returns engine_swap_refused / unsupported_partition_layout instead of a plain Error.
- Race related: PGLite 89 pass / 39 skip / 0 fail; Postgres 148 pass / 0 fail.
- Final exact head 85e94d0649: all 11 gates return 0 (master-preserved, module-size, function-size, raw-sql-ratchet, rust-ci-evidence, store-boundary, store-boundary-tests, postgres-lanes, regen-all, typecheck, verify).
- Raw SQL unchanged: 5012 sites / 1103 files; execute_raw 4804, sql_template 187, driver_call 21.
- Text rules unchanged: trim=179, to_lowercase=228, is_whitespace=1, float_to_string=28. Appendix A: 59.
- Three-arm list: all 16 files pass. Per-arm counts match except expected engine-dependent applicability: partition tests 0/17/0 pass; failback 19/38/19. Updated pins: master-order 14/0, text-order 25/0, collation-report 14/0 on each arm. New member parity: unbound-tokens 3/0, carried-jobs 8/0 on each arm.
- Sweep: 155 files, 6 red: refresh-barrier-state-audit 0/1 (part8), remote-read-floor 1/1 (7b), shared-exposure-serves 5/1 (master), cli-contract 35/1 (master), engine-swap-kill.serial 8/2 (environment), remediation-command-resolution 4/1 (part8). These are the same red files as the accepted batch3 sweep.
- Census returns 123: 2814 pass / 51 skip / 47 todo / 5 fail across 206 files. Failure identities match b807f85ab3 after removing durations: remediation CLI fragments; valid_until writer allow-list; deferred-state inventory; moveSlugBindings missing-column propagation; write attribution inventory.
- Postgres arm on pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table). PART5_RULE409_REACHABLE_PRODUCT=1.
- First final run at e0ac6b83c7 stopped after regen-all/verify found three stale artifacts. Regeneration fixed them; the complete final run above uses 85e94d0649. No test was loosened.

Generators and hand edits:
Generated outputs only:
- test/engine-parity/coverage.tsv: `bun test/engine-parity/coverage.ts --write` (1490/1691 covered).
- test/fixtures/goldens/exports/runtime.json and types.json: `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/export-surface-golden.test.ts`.
- test/fixtures/goldens/sql-text/_classification.json: `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/engine-sql-sql-text.test.ts`.
- test/fixtures/goldens/rls-scope-inventory.json: `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/postgres-rls-scope-inventory.test.ts` on Postgres 5455.
- plugins/gbrain-context-engine/index.js: `bun run build:openclaw-plugin`.
- src/shadow/adapter-digests.generated.ts: `bun scripts/build-adapter-digests.ts`.
- internal/docs/designs/rust-engine/status.md: `bun run build:rust-engine-status`.
Hand-edited registry/test inputs: test/engine-parity/coverage.ts FAMILIES; test/engine-surface-coverage.test.ts member names; test/helpers/postgres-engine-sql-cases.ts two OOS entries. No generated file was hand-edited. The other hand-written files implement the members, callers, report/doc entries, or tests; full 33-file list is in the checkpoint evidence.

Reviewer-family correction required by ckpt-10a (quotes from run logs):
Q1 / R1: "Runtime provider: not exposed; model name/version: not exposed; reasoning effort setting: not exposed." Family not shown.
Q2 / R2: "Provider: OpenAI. Model name/version: not exposed. Reasoning effort setting: not exposed." Provider OpenAI shown; model family not named. Do not infer a model family from provider alone.
Q3 / R3: "**Runtime:** OpenAI / ChatGPT; exact model/version and reasoning effort: not exposed." ChatGPT family shown; effort not shown.
Q4 / R4: "Provider, model and reasoning effort: **not exposed**." Family not shown.
- MIG-01: R1 Q1 (not shown); R2 Q2 (provider only, family not shown); R3 Q3 (ChatGPT shown, COLLATE scope only); R4 Q4 (not shown, COLLATE scope only).
- MIG-04: R1 Q1 (not shown); R2 Q2 (provider only, family not shown); R3 Q3 (ChatGPT shown, COLLATE scope only); R4 Q4 (not shown, COLLATE scope only).
- MIG-06: R1 Q1 (not shown); R2 Q2 (provider only, family not shown); R3 Q3 (ChatGPT shown, COLLATE scope only); R4 Q4 (not shown, COLLATE scope only).
- COLLATE: R1 Q1 (not shown, earlier swap scope); R2 Q2 (provider only, family not shown, earlier swap scope); R3 Q3 (ChatGPT shown); R4 Q4 (not shown).
This replaces the earlier checkpoint's assumption that all four were counted rounds. You own the cap ruling. No reviewer read the new R or attach-race fixes. Gemini carbon/neon and second-family review remain unfulfilled.

PR body draft:
The draft now states that the three lists print master's order. It removes the three-read exception from Blast radius. It names all residuals: double replacement under the run's own fence; the identity-check/publish window; MIG-06 attach race now FIXED with the typed refusal. Agent names and r- record IDs are absent. Review and /ship receipt placeholders remain because those steps are not authorized yet.

Evidence:
https://github.com/garrytan/gbrain/tree/vorflux/part9-handoff-3/handoff-p9-3/evidence/r-85e94d0649
Includes red/green/revert-red, race related logs, exact-head gates/three-arm/sweep/census logs, draft body, and checkpoint. INDEX.tsv adds 235 log rows.

Pushed branches (verified at origin):
- vorflux/p9-b3r = f6fc83d7b03b18bb16907bd8198b432975a978c6
- vorflux/p9-b3s = 67a128f75f68790b8bfca394baffa614671d6a2e
- vorflux/part9 = 85e94d0649d92ff29511c5bffc3344892deafb36
- vorflux/part9-batch3 = b807f85ab3efb0667718fe2d2130e8b56ad28a85 (unchanged)
- vorflux/part9-handoff-3 = e8eb72528e6ec92f1159c88b31537928c8ea06af (evidence commit before checkpoint-file addition).

R162 spend: targeted test-first work bought proof that each caller preserves master order and the attach race gives the typed refusal. The first final attempt found missing generated outputs; its later repeated green gates/arms were avoidable cost. The complete final run bought exact-head evidence for all gates, 16 three-arm files, 155 sweep files, and unchanged census failure identities. No new reviewer or paid provider run started; no dollar amount is available from a meter here.
Relay unchanged: part8 dfa5fca286. No merges of 7cae05f87a, master c643da363d, 7b, rust-engine/main 31dafce26a, or vorflux/p9-init-red.
Optional pre-existing gap: extract --grammar uses listSlugHolderSourceIds but that caller lacks a collation-report entry. It is outside R's three callers and remains unchanged.

https://github.com/garrytan/gbrain/tree/vorflux/part9
