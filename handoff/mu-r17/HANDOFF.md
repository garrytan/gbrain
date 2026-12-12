# Round 17 handoff: multi-user Rust Unit B (`--as` preview and remote read visibility)

## State
- Base: `vorflux/mu-unitB` at 67077c9fcf. Head after this round: 1878d56532 (the linear branch
  `vorflux/mu-r17-lin`, pushed fast-forward to `vorflux/mu-unitB`). Its tree equals the work branch `vorflux/mu-r17`,
  which carries merge commits of the four family branches; the pushed history is the same commits cherry-picked in
  order with no merges. `sha-map.txt` maps each work-branch SHA (the SHAs in the notes below and in
  `inventory-r17.md`) to the pushed SHA.
- Not touched: trunk `rust-engine/multiuser` and `vorflux/multiuser-trunk7-backup` (both 52cfac9222).
- No /autoplan and no /ship ran: this is a fix round on an internal branch under the brief.

## What changed for a user
An operator's local `--as <member>` preview, and in some cases a remote member, now get only what the member's own
key gets on these reads: get_page, fetch, check_claims, page history (get_versions), dated reads (as_of, known_as_of),
segmented page sizes, assemble_evidence held rows, explain_target arm traces, think and synthesize, the query think
escalation, saved facts in search and recall, entity cards and the context_pack brief (open loops), recall contested
counterparts, memory_recall / context_pack / delta (private facts and secret redaction), get_tags, get_chunks,
search_exact, entity reads (quoting, quarantine), takes holders, whois, pinned questions, sources, links, identity
groups, orphans and rank_entities. Trusted local callers and the remote owner read as before.

## Items (work-branch SHAs; red = new test on base 67077c9fcf; green = at fix; revert = fix reversed)
Numbers are pass/fail. Arms: pglite, pg, embedded, served, config (Rust arms only for parity files).

| Item | red -> fix | file | red | green | revert |
|---|---|---|---|---|---|
| A1 fence strip under --as (lead) | 6610e05016 -> 12814b2bdd | engine-parity/hidden-citation-as-preview-fences | 0/4 x5 arms | 4/0 x5 (head) | 0/4 x5 (at fix commit) |
| A1 known_as_of fences | 6610e05016 -> 12814b2bdd | known-as-of-as-preview-fences | 0/1 pglite, pg | 1/0 | 0/1 (at fix commit) |
| A1 check_claims (moved test) | 5ff4d96af4 (fix 12814b2bdd) | claims-as-preview-fences | 0/1 pglite, pg | 1/0 | 0/1 (claims.ts hunk reversed at head) |
| A2 get_versions | aa2bd04e52 -> c2aacfcf1c | hidden-citation-as-preview-fences | 0/4 x5 | 4/0 x5 | 3/1 x5 (head) |
| E1 segmented size | 46c860749b -> ad94638c22 | hidden-citation-as-preview-segmented-bytes | 0/2 x5 | 2/0 x5 | 1/1 x5 (head) |
| E2 coverage existence oracle | 0f0b68c97e -> 78e7c8f7c6 | known-as-of-as-preview-coverage | 0/1 pglite, pg | 1/0 | 0/1 |
| F1 assemble_evidence held row | c792678d44 -> 2bcdb7c88a | held-row-as-preview-evidence | 1/1 pglite, pg | 2/0 | 1/1 (head; the second case is the aroundChunk pin) |
| NOTE 6 explain_target returned page | 1fdce4c519 -> 222462591b | engine-parity/hidden-citation-explain-returned | 1/1 x5 | 2/0 x5 | 1/1 x5 |
| T1 think / synthesize | 8c0bd4f2bb -> c66148ddd6 | engine-parity/think-as-preview | 1/3 x5 | 4/0 x5 | 1/3 x5 |
| T2 query think escalation | 5c94c55faa -> 1037de1622 | search/crag-think-as-preview.serial | 1/1 pglite, pg | 2/0 | 1/1 |
| S1 entity saved facts, hidden-title facts | 5cde374a20 -> 4c0000a67e | engine-parity/saved-facts-as-preview-entity-reads | 0/2 x5 | 2/0 x5 | 0/2 x5 |
| S2 entity card open loops | c247b26157 -> 0cad8c01e5 | entity-card-as-preview-open-loops | 0/1 pglite, pg | 1/0 | 0/1 |
| S3 context_pack brief open loops | eb0d31b8d6 -> 38087f135f | pack-brief-as-preview-open-loops | 0/1 pglite, pg | 1/0 | 0/1 |
| S4 recall contested counterpart | 59953123a3 -> afe06d8ce6 | recall-as-preview-contested | 0/1 pglite, pg | 1/0 | 0/1 |
| G1 memory_recall / context_pack / delta | b0e675657d -> 3e55c0949a | facts-as-preview-recall-redaction | 0/1 pglite, pg | 1/0 | 0/1 |
| C1 quoting, quarantine, file: uri | 05fb81534f, e2949b470f -> ee01147861 | engine-parity/quote-quarantine-as-preview (8 cases) | 0/8 x5 | 8/0 x5 | 0/8 x5 |
| C2 dated read edition and reason | c3e0f84a5a -> 1800c4217f | engine-parity/quote-as-preview-as-of | 0/1 x5 | 1/0 x5 | 0/1 x5 |
| C3 recorded-time source, editions, quoting | b75364313a -> 65b9a9776e | known-as-of-as-preview-quote | 0/1 pglite, pg | 1/0 | 0/1 |
| D takes holders | b1479f93ec -> 3ac33fbf0c | engine-parity/as-preview-takes-holders-questions | 1 fail x5 | 0 fail x5 | 1 fail x5 |
| D whois | dfcd5dd6ce -> c1fc9a0eba | same file | 2 fail x5 | 0 x5 | 1 x5 |
| D questions | 84bb20980e -> 5fb07a44d8 | same file | 3 fail x5 | 0 x5 | 1 x5 |
| D sources | 7d4b6d6561 -> 92c9b75a17 | as-preview-source-scope | 2 fail pglite, pg | 0 | 2 |
| D links (+ context.ts:808, links.ts:394) | 6d29e611cb -> 20257c0ad7 | same file | 8 fail | 0 | 6 |
| D identity | c29b78f38d -> d020d0e910 | same file | 10 fail | 0 | 2 |
| D orphans | 6963d5cb01 -> 3164284907 | same file | 12 fail | 0 | 2 |
| D rank (coverage, excludePrivate) | 0cf679a0a3 -> 62eea933f4 | same file | 16 fail | 0 | 4 |
| D rank omitQuarantined (graph-rank.ts:160) | a7f8b8760b (test written after the fix) | as-preview-rank-duplicates | 0/1 pglite, pg | 1/0 | 0/1 (line-160 hunk reversed at head) |

Notes on the numbers:
- The served-arm remote leg runs in process where the served wire refuses the read (typed refusal); the `as` and
  `local` legs run on every arm.
- Revert numbers at head for A1 fail on module load (reader-body.ts is imported by later commits), so the A1 revert
  numbers are from the fix commit itself.
- D-family Rust-arm fail counts include the unregistered tally row before registration; after registration
  (83305a5252 work-branch a48c70cb39) every new parity file runs 0 fail on embedded, served and config.
- The rank omitQuarantined test commit lands after its fix in history; its red was measured on base and by reversing
  only that hunk at head.

## Inventory
`inventory-r17.md`. Round 16 had 46 LEAK-OPEN and 19 PARTIAL rows; round 17 has 0 and 0 (CLOSED 101,
NOT-READ-VISIBILITY 81, ALREADY-COVERED 21, total 203). The four GUESS/UNTRACED sites are settled with reasons.

## Gates (head)
- Pass: typecheck (tsc 0), `cargo test -p gbrain-store` (289 suites, 4105 pass, 0 fail, 20 ignored),
  check:regen-all with bun 1.4.4 (25 artifacts fresh), check:engine-sql-ratchet, check:engine-dynamic-import,
  check:jsonb, check:jsonb-params, check:postgres-lanes (2172 files, 1 allowlisted), check:test-isolation,
  check:openclaw-plugin.
- Same at base: check:module-size 5 FAIL (serve-http 953/949, hybrid 1566/1565, error-registry 1712/1707, facts
  1509/1506, page-prepare 1515 > 1500); check:function-size 3 FAIL (publishMutation 310, connectServed 312,
  sessionCalls 305). facts.ts and pages.ts did not grow (1509, 728 vs base 746).
- Served sets: env and config routes each ran 341 of 341 files, 7 red, the same 7 as base: collate-persistence-b,
  credential-grant-writes, remote-links, served-remote-oauth-principal, served-remote-skills-catalog,
  served-remote-write-requests, unbound-claim.

## Rerun (r17-rerun-files.txt: r16's 421 files plus every new or changed test and the related lists; 608 files)
- Head: pglite 608 files 8495 pass / 48 fail (20 red files); pg 221 files 1887 / 8 (6 red); embedded 104 files
  606 / 0.
- Base (588 files that exist there): pglite 8071 / 50 (19 red); pg 1830 / 8 (6 red); embedded 578 / 0.
- New red at head vs base: none. Two serial files (rust-host-member-reads, rust-owner-ipc-audience-takeover) looked
  new because the base worktree had no Rust addon and skipped them; with the same addon they fail the same one case
  at base. rust-owner-ipc-remote-check is red at base without the addon and green at head.
- Base-red files: access-labelled-only-fail-closed, access-member-personal-sources (+ .serial, -as, -preview),
  access-archived-personal-source.serial, access-owner-protected-sections-gst3058, access-ungranted-member-writes,
  access-writes, engine-sql-caller-raw-sql-pins (4), engine-surface-coverage, entity-card-perf.slow,
  rust-engine-capital-read, rust-engine-legacy-spelling-write, rust-served-trust-floor-inventory,
  search-operator-meeting-quote, serve-stdio-roundtrip, remote-postgres-hook-budgets.serial,
  rust-host-member-reads.serial, rust-owner-ipc-audience-takeover.serial, large-pages/pinned-segmented-reads,
  owner-private-fact-edits-gst3064, prune-noisy-mentions-belief-fastpath.

## Residuals (accepted, named)
- page-mutations.ts:663 write trust; authority partials; the 6 member_mismatch served files; 10b overlay;
  inventory/export-surface-golden; module-size and function-size base failures; served-arm typed refusals
  (hidden-citation-as-preview-segmented-bytes pins 0 equal / 2 stopped on the raw-SQL refusal of the segmented reader;
  check_claims is declined by the Rust page list, so its test runs pglite/pg only); base-red files above; the
  lane-2.tsv:6 stop pin (past due).
- History: the round's first commits add "Root A/E" comment labels that the label commits remove later; the final
  tree has none, but those intermediate commits carry them. Older history keeps earlier labels.
- Two `EMBER` mentions stay as data, not comments: the `#[ignore = ...]` string in rust clock_floor.rs:248 and data
  rows in test/fixtures/served-member-lists/a1-arg-guards.tsv, internal/docs/research/served-remote-proof-overrides.tsv
  and scripts/engine-raw-sql-baseline.tsv:238 (tests compare those bytes).

## Census
Regenerated at the work head (bun scripts/rust-census/census.ts, Postgres arm on, 755 s). Rust statuses per row and the
37 packages are the same as the committed report: cli 278 rows (234 equal, 18 differs, 13 refused, 13 skipped), mcp
194 (175 equal, 5 differs, 14 refused). The only moved cell is the Postgres arm of `salience --json` (equal to
differs): the score decays with the wall clock and the arms ran 0.2 s apart. The committed report was kept as it is.

## Scripts
- `arms-p.sh <tag> <file> [arms]` (env WT, DB, LOGDIR, ADDON): one file on the named arms.
- `item-p.sh <tag> <red> <fix> <patch> <file> [arms]` (env WT scratch worktree, DB, LOGDIR): red on base, green at
  fix, revert with `git apply -R <patch>`.
- `rerun-p.sh <tag> <list>` (env WT, DB, P): pglite (P-way), pg for listed Postgres-lane files, embedded for parity.
- `quick.sh <list> <tag>`: pglite parallel run.
- `patches/`: the fix diffs (fix*.patch) and the head-level revert diffs (rev*.patch).
- check:regen-all needs bun 1.4.4 on PATH (https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-x64.zip).
