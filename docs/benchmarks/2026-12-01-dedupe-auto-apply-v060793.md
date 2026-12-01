# Keyless measurement of gbrain dedupe auto --apply and reconcile at v0.60.793.0

- **We learned that gbrain v0.60.793.0 eliminates every false merge and disk-mutation defect found at v0.60.791.0 in
  `gbrain dedupe auto --apply`, reaching 100.0% pairwise precision (60 of 60 person joins, 0 of 488 false merges) on
  both stress worlds.** Cross-source C2 person linking moved from 0 of 40 to 40 of 40 (20 of 20 transliteration pairs
  and 20 of 20 married-name pairs), in-source C7 collapses dropped from 29 to 30 false merges down to 0 of 488 while
  keeping all 20 of 20 true in-source duplicates, and `--db-only` brains had 0 of 2,106 source Markdown files mutated on
  disk (down from 49 to 50). Combined with `gbrain dedupe reconcile` (17 of 17 clean company links, 0 of 172 false
  merges), automatic linking reaches 77 of 77 (100.0% precision, 95% CI 95.2% to 100.0%) and 0 of 676 false merges
  (0.0%, 95% CI 0.0% to 0.6%) on both the dev seed (`20261117`) and the November 18 counted head-to-head seed
  (`1975418963`). On these two synthetic stress worlds, none of the v0.60.791.0 false-collapse families (`team-*`
  mailboxes and `releases-*` / `engineering-*` organization GitHub logins) or `--db-only` disk mutations recurred.
  However, a direct check of the pinned classifier shows that brand-style organization GitHub logins without a
  recognized role prefix (such as `exampleco`) shared by two distinct same-source namesakes still classify as `C7`
  (`shared github`) and remain eligible for automatic collapse, so operators should still inspect `gbrain dedupe auto`
  (dry-run) before running `--apply` on real brains.
- **We learned that recall of automatic linking remains conservative at 19.2% for people (60 of 312) and 13.7% for
  companies (17 of 124), because `scanPeople` skips exact cross-source copies and `C1` stays review-only.** All 20 of
  20 `same-exact` person pairs share slug, name, and email across sources, so `scanPeople`'s `isCopy` filter skips them
  (`skipped.copies: 245`) before candidate classification rather than queueing them for `C1` review, while the 39
  non-copy pairs classified as `C1` remain outside `AUTO_CLASSES` (`C2` and `C7` only). In addition, the read-only finder preview
  (`gbrain dedupe --preview --json`) still reports 36 of 488 false merges under `finder:auto-link` on recycled GitHub,
  wrong LinkedIn, and declared-id typo families, and `gbrain dedupe reconcile --json` still omits the company auto-link
  summary that `entity-identity-list --json` records.
- **We confirmed that both blocking keyless blind-spot CI gates stay 100% green on v0.60.793.0.** `people-merge-round-trip`
  passed 15 of 15 round trips with 0 damage and 0 canary leaks, and `swap-plan-adversary` passed 2 of 2 passing controls
  and refused 80 of 80 adversarial cases after updating the plan-layer fixture to match v0.60.793.0's published
  `engine-bench.eval-gates/1` schema.

This measurement re-runs the exact keyless write-path protocol from the
[v0.60.791.0 measurement](2026-12-01-dedupe-auto-apply-v060791.md) against gbrain v0.60.793.0
([`e463caf11`](https://github.com/garrytan/gbrain/tree/e463caf114003cae24ad9570b7064a32a6934c31)), which ships the
person dedupe fix (`garrytan/gbrain#10844`). Machine-readable summaries are in
[2026-12-01-dedupe-auto-apply-v060793/summary.json](2026-12-01-dedupe-auto-apply-v060793/summary.json), alongside the
committed raw command outputs for both seeds
([records/seed-20261117/auto-apply.json](2026-12-01-dedupe-auto-apply-v060793/records/seed-20261117/auto-apply.json),
[records/seed-20261117/identities-reconcile.json](2026-12-01-dedupe-auto-apply-v060793/records/seed-20261117/identities-reconcile.json),
[records/seed-20261117/imports.jsonl](2026-12-01-dedupe-auto-apply-v060793/records/seed-20261117/imports.jsonl),
[records/seed-1975418963/auto-apply.json](2026-12-01-dedupe-auto-apply-v060793/records/seed-1975418963/auto-apply.json),
[records/seed-1975418963/identities-reconcile.json](2026-12-01-dedupe-auto-apply-v060793/records/seed-1975418963/identities-reconcile.json),
and [records/seed-1975418963/imports.jsonl](2026-12-01-dedupe-auto-apply-v060793/records/seed-1975418963/imports.jsonl)).

## What changed from v0.60.791.0 to v0.60.793.0

Both seeds (`20261117` dev and `1975418963` counted head-to-head) produced identical write-path metrics at
v0.60.793.0:

| Check (both seeds `20261117` and `1975418963`) | v0.60.791.0 (`13e70cb42`) | v0.60.793.0 (`e463caf11`) | Change |
|---|---:|---:|---|
| Person C2 links applied (`dedupe auto --apply`) | 0 / 40 | **40 / 40** | +40 (20 transliteration + 20 married-name) |
| Person C7 true collapses applied | 20 / 20 | **20 / 20** | Unchanged (`same-within-source`) |
| Person false merges (`auto-apply:applied`) | 29/488 (5.9%), 30/488 (6.1%) | **0 / 488 (0.0%, CI 0.0% to 0.8%)** | -29 to -30 false merges |
| Person pairwise precision (`auto-apply:applied`) | 40.8% (20/49), 40.0% (20/50) | **100.0% (60/60, CI 94.0% to 100.0%)** | +59.2 to +60.0 pts |
| Person designed recall (`auto-apply:applied`) | 6.4% (20/312) | **19.2% (60/312, CI 15.2% to 24.0%)** | +12.8 pts |
| `--db-only` source Markdown mutations on disk | 49 (dev), 50 (counted) | **0 / 2,106 files** | Full SHA-256 tree match before/after |
| Company auto-links (`dedupe reconcile`) | 17 / 17 (0/172 FP) | **17 / 17 (0/172 FP, CI 0.0% to 2.2%)** | Unchanged (100.0% precision) |
| Combined `auto-apply+reconcile:applied` false merges | 29/676 (4.3%), 30/676 (4.4%) | **0 / 676 (0.0%, CI 0.0% to 0.6%)** | -29 to -30 false merges |
| Combined `auto-apply+reconcile:applied` precision | 56.1% (37/66), 55.2% (37/67) | **100.0% (77/77, CI 95.2% to 100.0%)** | +43.9 to +44.8 pts |
| Combined `auto-apply+reconcile:applied` B-cubed F1 | 0.890 | **0.907** | +0.017 |

## Setup and recount commands

Each world uses the `person-dedupe` generator (`per-family = 20`, 2,106 pages: 1,560 base people, 16 founder pages,
and 530 company pages across `work` and `home`), imported into a fresh `--db-only` PGLite brain with `--no-embed`
and stripped provider keys, using a forked `gbrain-base-v2` schema pack (`er_h2h_v1`) that declares `external_id` on
`person`. Every file under the world directory was SHA-256 hashed before `gbrain dedupe auto --apply`, after
`auto --apply`, and after `gbrain dedupe reconcile`; 0 of 2,106 files changed on either seed.

Every `auto-apply:applied`, `reconcile:company-auto-link`, and `auto-apply+reconcile:applied` figure below recounts
directly from the committed records without running gbrain:

```bash
for seed in 20261117 1975418963; do
  rc=0
  bun eval/runner/person-dedupe.ts --seed "$seed" --per-family 20 \
    --auto-json "docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793/records/seed-$seed/auto-apply.json" \
    --identities-json "docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793/records/seed-$seed/identities-reconcile.json" \
    --finder-imports "docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793/records/seed-$seed/imports.jsonl" \
    --finder-build "v0.60.793.0 (e463caf11)" --output "/tmp/pd-recount-793-$seed" || rc=$?
  test "$rc" -eq 0 -o "$rc" -eq 1
done
```

(The runner exits 1 for the expected `same_exact_recall` shortfall of 7 of 40 rather than 40 of 40, while malformed
inputs exit 3 and fail the loop: all 20 of 20 `same-exact` person pairs share slug, name, and email across sources and
are skipped as cross-source copies by `scanPeople`'s `isCopy` filter, and 13 of 20 `co-same-exact` company pairs do
not meet company auto-link's strict key criteria.)

## Results at gbrain v0.60.793.0

Measured at gbrain v0.60.793.0
([`e463caf11`](https://github.com/garrytan/gbrain/tree/e463caf114003cae24ad9570b7064a32a6934c31)) from evals commit
`88ed9fb38`. Stress rates reflect planted adversarial families, not field prevalence.

### Dev world (seed `20261117`, 2,106 pages)

| Arm | Scope | False-merge rate (designed) | Recall (designed) | Pairwise precision | B-cubed F1 | Cross-type merges |
|---|---|---:|---:|---:|---:|---:|
| `auto-apply:applied` (`dedupe auto --apply`) | People | 0.0% (0/488; CI 0.0% to 0.8%) | 19.2% (60/312; CI 15.2% to 24.0%) | 100.0% (60/60; CI 94.0% to 100.0%) | 0.913 | 0 |
| `reconcile:company-auto-link` (`dedupe reconcile`) | Companies | 0.0% (0/172; CI 0.0% to 2.2%) | 13.7% (17/124; CI 8.7% to 20.9%) | 100.0% (17/17; CI 81.6% to 100.0%) | 0.888 | 0 |
| `auto-apply+reconcile:applied` | Combined | 0.0% (0/676; CI 0.0% to 0.6%) | 17.7% (77/436; CI 14.4% to 21.5%) | 100.0% (77/77; CI 95.2% to 100.0%) | 0.907 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | People | 7.4% (36/488; CI 5.4% to 10.0%) | 18.6% (58/312; CI 14.7% to 23.3%) | 61.7% (58/94; CI 51.6% to 70.9%) | 0.903 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | Companies | 0.0% (0/172; CI 0.0% to 2.2%) | 16.9% (21/124; CI 11.4% to 24.5%) | 100.0% (21/21; CI 84.5% to 100.0%) | 0.892 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | Combined | 5.3% (36/676; CI 3.9% to 7.3%) | 18.1% (79/436; CI 14.8% to 22.0%) | 68.7% (79/115; CI 59.7% to 76.5%) | 0.900 | 0 |
| `finder:proposed` (`dedupe --preview` non-conflict) | Combined | 53.3% (360/676; CI 49.5% to 57.0%) | 67.2% (293/436; CI 62.7% to 71.4%) | 44.7% (293/655; CI 41.0% to 48.6%) | 0.887 | 0 |

### November 18 counted head-to-head world (seed `1975418963`, 2,106 pages)

| Arm | Scope | False-merge rate (designed) | Recall (designed) | Pairwise precision | B-cubed F1 | Cross-type merges |
|---|---|---:|---:|---:|---:|---:|
| `auto-apply:applied` (`dedupe auto --apply`) | People | 0.0% (0/488; CI 0.0% to 0.8%) | 19.2% (60/312; CI 15.2% to 24.0%) | 100.0% (60/60; CI 94.0% to 100.0%) | 0.913 | 0 |
| `reconcile:company-auto-link` (`dedupe reconcile`) | Companies | 0.0% (0/172; CI 0.0% to 2.2%) | 13.7% (17/124; CI 8.7% to 20.9%) | 100.0% (17/17; CI 81.6% to 100.0%) | 0.888 | 0 |
| `auto-apply+reconcile:applied` | Combined | 0.0% (0/676; CI 0.0% to 0.6%) | 17.7% (77/436; CI 14.4% to 21.5%) | 100.0% (77/77; CI 95.2% to 100.0%) | 0.907 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | People | 7.4% (36/488; CI 5.4% to 10.0%) | 18.6% (58/312; CI 14.7% to 23.3%) | 61.7% (58/94; CI 51.6% to 70.9%) | 0.903 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | Companies | 0.0% (0/172; CI 0.0% to 2.2%) | 16.9% (21/124; CI 11.4% to 24.5%) | 100.0% (21/21; CI 84.5% to 100.0%) | 0.892 | 0 |

### Breakdown of applied joins and class counts

On seed `20261117`, `gbrain dedupe classes --json` classified 698 person pairs (`C1: 39, C2: 53, C3: 43, C5: 100, C6: 443, C7: 20`, `skipped.copies: 245`); seed `1975418963` classified 699 pairs (identical counts except `C6: 444`).

- **C2 links (40 applied, 0 false merges):** 20 of 20 `same-transliteration` pairs and 20 of 20 `same-married-name` pairs linked via `dedupe:confirm` identity rows, while the remaining 13 `C2` pairs with genuinely disagreeing names stayed held.
- **C7 collapses (20 applied, 0 false merges):** all 20 of 20 `same-within-source` pairs collapsed in the database only (`"store": "database"`), while both adversarial families that failed at v0.60.791.0 (`diff-transitive-chain`, previously 20 of 40, and `diff-shared-github-account`, previously 9 to 10 of 40) dropped to 0 of 40 false merges.
- **Company auto-links (17 applied, 0 false merges):** `gbrain dedupe reconcile` produced 17 `dedupe:auto` company identity rows (`co-same-exact` 7/20, `co-same-legal-suffix` 3/20, `co-same-multi-domain` 3/20, `co-diff-acquired` same-company pairs 4/20; 0 of 16 `co-diff-founder-linkedin` cross-type or different-company merges).

## Blocking keyless blind-spot gates at v0.60.793.0

Both blocking blind-spot CI gates were re-run on clean trees (`dirty: false`) against v0.60.793.0 (`people-merge-round-trip` at `88ed9fb38`, `swap-plan-adversary` at `940bbc338`):

- **`people-merge-round-trip`:** PASS, 15 of 15 round trips effective across dev seeds 1 to 3 (0 pages changed, 0 trust tiers lowered, 0 pending proposals left, 0 orphaned edges, 0 owner edits lost, 0 tag sources changed, 0 privacy leaks). Receipt: [people-merge-round-trip.receipt.json](2026-12-01-dedupe-auto-apply-v060793/records/blind-spots/people-merge-round-trip.receipt.json).
- **`swap-plan-adversary`:** PASS, 2 of 2 controls READY, 0 of 80 adversarial cases READY (50 evaluator, 30 plan-layer fixtures). Receipt: [swap-plan-adversary.receipt.json](2026-12-01-dedupe-auto-apply-v060793/records/blind-spots/swap-plan-adversary.receipt.json). Note: v0.60.793.0 updated gbrain's `src/shadow/eval-gates.ts` to parse the real `engine-bench.eval-gates/1` schema published by gbrain-evals (string `schema_version`, decimal-string `engine_format_version`, string `threshold`, array `rows` and `losses`); we updated the synthetic plan fixture in [`eval/runner/swap-plan-adversary.ts`](../../eval/runner/swap-plan-adversary.ts) and case `P10` in [`eval/generators/swap-plan-adversary-cases.ts`](../../eval/generators/swap-plan-adversary-cases.ts) to emit that published schema so `P00` passes and `P10` tests `eval_gates_not_run:E2`.

## Disclosures

gbrain is Garry Tan's own project.
