# Round 18 handoff: multi-user Rust Unit B (`--as` preview read visibility, round 4 verdict fixes)

## State
- Base: `vorflux/mu-unitB` at 1878d56532 (round 17 head). Head after this round: 060865e1b3, pushed fast-forward to
  `vorflux/mu-unitB` from the linear work branch `vorflux/mu-r18` (no merges, no rebase, no force push, no PR).
- Not touched: trunk `rust-engine/multiuser` and `vorflux/multiuser-trunk7-backup` (both 52cfac9222).
- No /autoplan and no /ship ran: this is a fix round on an internal branch under the brief.
- Ruling EMBER-mu-r18-split-1 (option A) applies: items 1-13 closed test-first; the sweep (item 14) is NOT complete.
  Round 19 runs in a new session and must take the open rows below to zero.

## What changed for a user
An operator's local `--as <member>` preview now gets only what the member's own key gets on: reveal_secret, recall
grep, memory_recall own facts and source-named recall, the segmented markdown window, context_pack and delta
(include_private, include_quarantined, core block), entity cards and name lookup (edges, quarantine, text mentions,
dated relationship notes), search and query other_names, contested counterparts and quoted evidence, transcript
timeline quotes, learned, extraction_pending, recorded-time owner reads, known_names, the ingest log, the action
ledger, open loops, stats, health, status snapshot, skills catalog, write attribution, code reads, write receipts,
held-write replies, the advisor and doctor reports, and every read-scoped op that also writes (source floor). Every
remote reader also loses hidden citation bullets in learned and extraction_pending. Trusted local callers, the remote
owner and fully entitled callers read as before. A remote caller with no source grant keeps the default core block.

## Items (red = test present, fix absent, at the fix's parent; green = at fix; revert = fix's src/scripts hunks reversed at the fix)
Numbers are passing cases of the file's total at that point (later cases belong to later items). All 75 item/arm
rows: red < green and revert == red (`item-matrix.txt`). Parity files ran on 5 arms: pglite, pg, embedded, served,
config. Other files ran on pglite and pg. Every test has a `--as` arm; parity tests also run the remote member and
local legs.

| Item | test -> fix | file (cases at head) | red | green | revert | arms |
|---|---|---|---|---|---|---|
| 1 reveal_secret | 2b9bd7955e -> 83572f2f1d | as-preview-secret-learned-review (4) | 0 | 1 | 0 | pglite, pg |
| 2 recall grep oracle | a5cb4dc807 -> 685f08888f | engine-parity/as-preview-grep-own-entity-timeline (8) | 0 | 2 | 0 | x5 |
| 3 learned | 2b9bd7955e -> 8f97d9a9d8 | as-preview-secret-learned-review | 1 | 2 | 1 | pglite, pg |
| 4 memory_recall own facts, source-named | a5cb4dc807, 2d5a32830e -> c63c550554 | grep-own-entity-timeline | 2 | 3 | 2 | x5 |
| 4 (same) | 2d5a32830e -> c63c550554 | as-preview-cross-source-search-reads (5) | 0 | 1 | 0 | pglite, pg |
| 5 segmented markdown window | a5cb4dc807 -> 271c2cd252 | grep-own-entity-timeline | 3 | 4 | 3 | x5 |
| 6 context_pack / delta flags, core block | 744ae3f95f -> 52885b4433 | grep-own-entity-timeline | 4 | 5 | 4 | x5 |
| 6 (same) | 744ae3f95f -> 52885b4433 | as-preview-pack-core-sources (1) | 0 | 1 | 0 | pglite, pg |
| 7 entity card, entity names | a5cb4dc807, 2d5a32830e -> f69483209d | grep-own-entity-timeline | 5 | 7 | 5 | x5 |
| 7 (same) | 2d5a32830e -> f69483209d | cross-source-search-reads | 1 | 2 | 1 | pglite, pg |
| 8 search other_names, contested, evidence quoting | 2d5a32830e -> 77077c9a01 | cross-source-search-reads | 2 | 5 | 2 | pglite, pg |
| 9a timeline-quote | a5cb4dc807 -> fd63e0e503 | grep-own-entity-timeline | 7 | 8 | 7 | x5 |
| 9b extraction_pending | 2b9bd7955e -> 2e43b266b0 | secret-learned-review | 2 | 3 | 2 | pglite, pg |
| 10a known_names | c4565e6549 -> 0c195b79b5 | as-preview-operator-diagnostics (8) | 0 | 1 | 0 | pglite, pg |
| 10b ingest log | c4565e6549 -> d0dd8bd4ac | operator-diagnostics | 1 | 2 | 1 | pglite, pg |
| 10c ledger | c4565e6549 -> 8741c73299 | operator-diagnostics | 2 | 3 | 2 | pglite, pg |
| 10d open loops | c4565e6549 -> c60782eb5c | operator-diagnostics | 3 | 4 | 3 | pglite, pg |
| 10e stats, health, status snapshot, skills catalog | c4565e6549 -> 21b1d17913 | operator-diagnostics | 4 | 5 | 4 | pglite, pg |
| 10f write attribution, host path | c4565e6549 -> b692057f3a | operator-diagnostics | 5 | 6 | 5 | pglite, pg |
| 11 known-as-of owner preview | 2b9bd7955e -> 8e66213c7e | secret-learned-review | 3 | 4 | 3 | pglite, pg |
| 12a code reads (per handler) | c4565e6549 -> f8b9d06e05 | operator-diagnostics | 6 | 7 | 6 | pglite, pg |
| 12b write receipts (per handler) | c4565e6549 -> beb599686e | operator-diagnostics | 7 | 8 | 7 | pglite, pg |
| 13 page-body baseline | bc4528da2d | check:page-body-readers | - | 5 violations (= base) | - | gate |
| 14 sweep, helper h1 hidden target | aba774d7d7 -> d35f61a598 | as-preview-helper-clusters (4) | 0 | 1 | 0 | pglite, pg |
| 14 sweep, h3 held-write proposal | aba774d7d7 -> 12c5b75f1b | helper-clusters | 1 | 2 | 1 | pglite, pg |
| 14 sweep, h4 untrusted rendering | aba774d7d7 -> 24137e77dc | helper-clusters | 2 | 3 | 2 | pglite, pg |
| 14 sweep, h5 advisor/doctor | aba774d7d7 -> e12d251841 | helper-clusters | 3 | 4 | 3 | pglite, pg |
| 14 sweep, h2 read-scope source floor | dae22a9fdf -> dbae577383 | as-preview-read-scope-floor (2) | 1 | 2 | 1 | pglite, pg |
| 14 sweep, h3b relationship notes | d1f14c8182 -> c195595778 | as-preview-remote-mark-reads (1) | 0 | 1 | 0 | pglite, pg |
| 14 ratchet | 0865232a4c -> 6b1af2ab95 | check-remote-flag-reads (7) | 0 | 7 | 0 | pglite |
| 15 inventory-r17 corrections | - | inventory-r18.md section "inventory-r17 corrections" | - | - | - | doc |

Notes:
- Item 8: the evidence budget clamp (resolveEvidencePlan) stays the local one under `--as`; only quoting follows the
  member. This is intended: the clamp is a cost limit, not a visibility rule.
- Item 12: per-handler gating (ruling: option C, central routing, rejected). The CLI `--as` path still calls
  op.handler directly and does not run the MCP admission pipeline; inventory-r18.md "Item 12" lists the dispatch-only
  checks it skips and how each is covered.
- Red tests for items 1-13 were committed after base and measured at each fix's parent (earlier fixes present), not
  on 1878d56532 itself (as-preview-read-scope-floor also imports openAsPreviewFor, which base lacks).
- cfbb1d75c5 adds `openAsPreviewFor`, the one CLI function the tests use to open a `--as` preview (no behaviour change).

## Regressions found and fixed in this round
- P1 entity card source walk: a trailing comment in verbs.ts:320 cut `surfaceCeiling, sources, variants` from the
  entity card options (introduced by item 7). Tests 369f4ed2c0 (second-source card) and 5914d90190 (honorific variant),
  fix aca541ae86. as-preview-source-scope on pglite and pg: 18/2 at the parent, 20/0 at fix, 18/2 reverted; the variant
  cases 0/2 at the parent, 2/2 at head.
- Core block for a remote caller with no source grant: item 6 narrowed it for every remote caller, so
  served-remote-g1-core-block went red (1/1, `default: false`) on pglite, pg and both served routes. Fix 060865e1b3 adds
  `previewSourceIds(ctx)` (context.ts): it narrows only when the caller runs a `--as` preview
  (`applyRemoteReadPolicy`, set only by src/cli/as-preview.ts). Result: g1-core-block 2/0 on pglite, pg, embedded and
  both served routes (base 2/0); as-preview-pack-core-sources stays 1/0 and goes 0/1 if previewSourceIds returns null.

## Inventory and the open count (the sweep is not complete)
`inventory-r18.md` (supersedes inventory-r17.md). 945 documented sites/decisions over the raw scan of src/, src/cli,
src/mcp and plugins (895 scan lines with `rg -a`):

| Class | Sites |
|---|---:|
| READ-VISIBILITY-CONVERTED (this round) | 62 |
| READ-VISIBILITY-HELPER (already on appliesHiddenCitationPolicy / federatedSearchScope / sourceScopeOpts) | 159 |
| READ-VISIBILITY-OPEN (round 19) | 114 |
| RV-DISPATCH | 7 |
| WRITE-TRUST | 202 |
| TRANSPORT/NOT-READ | 401 |

- Converted 62 + helper 159 = 221 read-visibility sites closed; 114 open sites (116 open allowlist rows, 202 reads).
- Allowlist ratchet `check:remote-flag-reads` (cheap tier of verify): 208 rows / 324 reads = OPEN 116/202,
  WRITE-TRUST 37/55, TRANSPORT 55/67, 0 TODO. A new `ctx.remote` read in an op fails; the allowlist can only shrink.
- No GUESS rows. Every NOT-READ mention carries a reason.
- Open sites by cluster (114): memory/page mutations and reply text 40; shared-skills policy/catalog/tool envelope 22;
  Rust owner read marks and served policy 8; enrichment service 7; source-scope ladder / reader admission 5; household
  and at-risk 4; page/fetch read projections 4; graph and relationship context 3; image-search host filesystem inputs 3;
  write receipts and conflict reads 3; chronicle and ontology replies 2; entity and historical-source resolution 2;
  known-names remaining 2; lean metadata/hot memory/output projection 2; takes 2; caller identity and readiness 1; delta
  session namespace 1; historical-read repair detail 1; learned decision replies 1; memory settings projections 1.
- Latent: the doctor tier/only branch (admin.ts:211 -> doctor/remote-tier.ts) still forwards the local ctx; native
  `--as` cannot reach it today. Listed under "Latent raw read-policy cleanup".

## Gates (head; static gates at aed1f23bc0, which differs from head only in facts.ts:821 and context.ts)
- Pass: typecheck, `cargo test -p gbrain-store` (289 suites, 4105 pass, 0 fail, 20 ignored), check:regen-all with bun
  1.4.4 (after aed1f23bc0 refreshed the shadow adapter digest), check:openclaw-plugin, check:remote-privacy-reads,
  check:chunk-visibility, check:remote-flag-reads, check:engine-sql-ratchet, check:engine-dynamic-import, check:jsonb,
  check:jsonb-params, check:postgres-lanes, check:test-isolation, check:getpage-scoped-write.
  At head the ratchet still reads 208 rows / 324 reads (060865e1b3 adds no ctx.remote read).
- Same as base: check:page-body-readers 5 violations; check:module-size 5 FAIL (serve-http 953/949, hybrid 1566/1565,
  error-registry 1712/1707, facts 1509/1506, page-prepare 1515 > 1500); check:function-size 3 FAIL (publishMutation 310,
  connectServed 312, sessionCalls 305). facts.ts did not grow (1509).
- Served sets (6b0b1f89d7, J=2): env and config each ran 342 of 342 files, 8 red: the 7 base-red files
  (collate-persistence-b, credential-grant-writes, remote-links, served-remote-oauth-principal,
  served-remote-skills-catalog, served-remote-write-requests, unbound-claim) plus served-remote-g1-core-block, fixed by
  060865e1b3 and rerun green on both routes (mini manifest). The full sets were not rerun at 060865e1b3.

## Rerun (r18-rerun-files.txt: the r17 list, the 10 new tests and every test that imports one of the 34 changed src files; 1030 files)
- pglite (1030 files) and the first 410 pg files ran at 6b0b1f89d7; the last 8 pg files and the embedded arm ran at
  060865e1b3 (the only later src change is the core-block fix, verified separately above).
- Head: pglite 1030 files 13540 pass / 140 fail (35 red files); pg 418 files 3730 / 15 (12 red); embedded 220 files
  1575 / 0 (0 red).
- New red at head vs base: none. Every red file was rerun at 1878d56532 and fails there with the same counts, except:
  - served-remote-g1-core-block (pglite 1/1, pg 1/1): green at base, red at 6b0b1f89d7, fixed by 060865e1b3 (2/0).
  - The 5 rust-* serial files on pglite (rust-access-derive, -record, -selfcheck-mode, rust-owner-ipc-remote-check,
    rust-session-owner-reads) and rust-session-owner-reads on pg fail only because rerun.sh sets no addon on those
    arms; with the addon they pass at head and at base (rust-session-owner-reads pg 4/0 at both).
  - entity-card-perf.slow read 4/2 under load (load average ~34); rerun alone at head it is 5/1, the same single p99
    case that fails at base.
- Base-red files (same counts at head): pglite: access-labelled-only-fail-closed 13/1, access-member-personal-sources 6/3
  (+ .serial 1/2, -as.serial 7/1, -preview.serial 0/2), access-archived-personal-source.serial 0/1,
  access-owner-protected-sections-gst3058 16/1, access-ungranted-member-writes 10/1, access-writes 12/1,
  disabled-member-write-parity 30/58, engine-sql-caller-raw-sql-pins 730/4, engine-surface-coverage 10/1,
  entity-card-perf.slow 5/1, explicit-read-admission-5081 25/7, fact-relevance-entity-first 1/3,
  facts-conversation-sites-sql-pin 42/1, gpt9-receipts-engine-parity 2/3, owner-private-fact-edits-gst3064 2/1,
  owner-private-fact-reads-gst3064 3/2, published-works-gates 15/1, relational-reads-sql-pin 14/1, requester-scope 28/1,
  rust-engine-capital-read 1/2, rust-engine-legacy-spelling-write 1/21, rust-served-trust-floor-inventory 5/1,
  search-operator-meeting-quote 16/1, serve-stdio-roundtrip 8/1, remote-postgres-hook-budgets.serial 8/1,
  search/output-redaction.serial 6/7. pg: access-labelled-only-fail-closed, access-member-personal-sources,
  access-owner-protected-sections-gst3058, access-ungranted-member-writes, access-writes,
  owner-private-fact-edits/reads-gst3064, published-works-gates, requester-scope, search-operator-meeting-quote.
- Full pass/fail totals over the 1030 files were not run at base; base was run only for the red files.

## Census
Regenerated at aed1f23bc0 (bun scripts/rust-census/census.ts, Postgres arm on, 1524 s). cli 279 rows: 235 equal,
18 differs, 13 refused, 13 skipped; mcp 194: 175 equal, 5 differs, 14 refused. Same as the committed report. The one
moved row, `sync --repo {repo} --no-embed --json`, read differs on the Rust and pg arms under load (load average ~34)
and equal when rerun alone. The salience pg cell differs from wall-clock decay (known). The committed report was kept.
labelOf (census.ts ~376) was not changed: the 279 vs 278 gap is still the duplicate key
`volunteer-context --window "user: 爱丽丝 said hi" --json`.

## Sizes vs 1878d56532
67 files, +2461/-339: src 35 files +192/-104 (34 without the generated digest, +191/-103), test 23 files +1446/-19,
scripts 6 files +581/-1. facts.ts 1509 -> 1509; private-visibility.ts 1494 -> 1498; evidence-delivery.ts 1769 -> 1769;
context.ts 1335 -> 1356; verbs.ts 1200 -> 1200.

## Residuals (named)
- Round 19: 114 open sites / 116 open allowlist rows (above). The doctor tier/only latent branch.
- Module-size and function-size base failures; page-body-readers 5 (base).
- Base-red files (rerun and served lists above).
- labelOf not changed; census sync row flaky under load.
- Earlier accepted residuals stay as named in round 17 (page-mutations.ts:663 write trust; authority partials; the 6
  member_mismatch served files; 10b overlay; served-arm typed refusals; lane-2.tsv stop pin; reviewer-label text as data).

## Scripts (`scripts/`)
- `arms.sh <tag> <file> [arms]` (env WT, DB, LOGDIR, ADDON): one file on pglite, pg, embedded, served, config.
- `item.sh <tag> <fix> "<files>" [arms]` (env WT scratch worktree, HEADREF for tally files): red at fix^, green at fix,
  revert with `git show <fix> -- src scripts | git apply -R`.
- `queueA.sh`, `queueB.sh`: the item.sh calls that produced `item-matrix.txt`.
- `rerun.sh <tag> <list>` (env WT, DB, ADDON, P): pglite (P-way, serial files one at a time), pg for Postgres-lane
  files, embedded for parity files; writes `/var/tmp/r18/s/<tag>.summary` (file arm rc pass fail).
  Note: its pglite arm sets no addon, so the rust-* serial files fail there; run them with the addon env.
- `served.sh <tag>` (env WT, J): served env and config sets.
- `inv-tools/`: the inventory scanners and unit mapper used for inventory-r18.md.
- check:regen-all needs bun 1.4.4 on PATH (https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-x64.zip).
