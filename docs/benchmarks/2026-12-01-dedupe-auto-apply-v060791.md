# Keyless measurement of gbrain dedupe auto --apply and reconcile at v0.60.791.0

- **We learned that gbrain's automatic company linking (`gbrain dedupe reconcile`) links 17 clean cross-source company
  pairs with 0 false merges on both worlds.** Across 172 designed different-company pairs (and 16 cross-type
  founder-company pairs), company auto-linking had 0.0% false merges (95% CI 0.0% to 2.2%), 100.0% pairwise precision
  (17/17; CI 81.6% to 100.0%), and 13.7% recall (17/124) on both the dev seed (`20261117`) and the November 18 counted
  head-to-head seed (`1975418963`). It deliberately skipped the 4 `clean` company pairs whose only shared key was a
  founder's personal LinkedIn `/in/` URL.
- **We learned that `gbrain dedupe auto --apply` for people makes 0 cross-source C2 links and produces a 5.9%–6.1%
  false-merge rate on in-source C7 collapses.** On dev seed `20261117`, it applied 0 C2 links and 49 C7 collapses: 20
  true duplicates and 29 false merges (5.9% of 488 designed different-person pairs, CI 4.2% to 8.4%; 40.8% pairwise
  precision; 6.4% recall). On counted seed `1975418963`, it applied 0 C2 links and 50 C7 collapses: 20 true duplicates
  and 30 false merges (6.1% of 488, CI 4.3% to 8.6%; 40.0% pairwise precision; 6.4% recall). Until gbrain tightens C7
  and fixes C2's hold conflict, do not turn on `gbrain dedupe auto --apply` unattended on brains with shared team
  mailboxes or shared organization GitHub accounts.
- **We verified that the Python `dedupe` head-to-head adapter (`eval/adapters/er-h2h/dedupe_arm.py`) now runs cleanly
  keyless via `uv`.** All four entity × configuration combinations (`people` and `companies` × `dedupe-default` and
  `dedupe-tuned`) trained on held-out seed `20261118` and scored dev seed `20261117` (2.7–8.9 seconds training plus
  0.1–0.5 seconds scoring per run) with provider keys stripped.

Earlier evaluations only scored `gbrain dedupe --preview --json` (the read-only finder). This measurement evaluates the
real write paths that landed through v0.60.791.0 (`gbrain dedupe auto --apply` and `gbrain dedupe reconcile`), using
no API keys and zero model spend. Machine-readable summaries are in
[2026-12-01-dedupe-auto-apply-v060791/summary.json](2026-12-01-dedupe-auto-apply-v060791/summary.json), alongside the
raw gbrain command outputs for both seeds
([records/seed-20261117/auto-apply.json](2026-12-01-dedupe-auto-apply-v060791/records/seed-20261117/auto-apply.json),
[records/seed-20261117/identities-reconcile.json](2026-12-01-dedupe-auto-apply-v060791/records/seed-20261117/identities-reconcile.json),
[records/seed-20261117/imports.jsonl](2026-12-01-dedupe-auto-apply-v060791/records/seed-20261117/imports.jsonl),
[records/seed-1975418963/auto-apply.json](2026-12-01-dedupe-auto-apply-v060791/records/seed-1975418963/auto-apply.json),
[records/seed-1975418963/identities-reconcile.json](2026-12-01-dedupe-auto-apply-v060791/records/seed-1975418963/identities-reconcile.json),
and [records/seed-1975418963/imports.jsonl](2026-12-01-dedupe-auto-apply-v060791/records/seed-1975418963/imports.jsonl)).

## Setup and commands

Both worlds use the `person-dedupe` generator (`per-family = 20`, 2,106 pages total: 1,560 base people, 16 founder
person pages, and 530 company pages across two sources, `work` and `home`), imported into fresh PGLite brains with
`--no-embed` and stripped provider keys, using a forked `gbrain-base-v2` schema pack (`er_h2h_v1`) that declares
`external_id` on `person` per `DECLARED_PERSON_ID_FIELD`.

Every world is copied before running `gbrain dedupe auto --apply`, because C7 collapse rewrites retired Markdown files
in place on disk (adding `merged_into`, `dedupe_collapse`, and `trust_tier: agent_written` to frontmatter) even when
initialized with `--db-only` and reporting `"store": "database"`.

[`eval/runner/person-dedupe.ts`](../../eval/runner/person-dedupe.ts) now accepts `--auto-json <file>` (for
`gbrain dedupe auto --apply --json`) and `--identities-json <file>` (for `gbrain entity-identity-list --json` after
`gbrain dedupe reconcile`) alongside `--finder-json`, `--finder-build`, and `--finder-imports`, scoring every arm with
the same transitive-closure scorer and import coverage guard. Every `auto-apply:applied`,
`reconcile:company-auto-link`, and `auto-apply+reconcile:applied` number below can be recounted directly from this
checkout without running gbrain:

```bash
for seed in 20261117 1975418963; do
  bun eval/runner/person-dedupe.ts --seed "$seed" --per-family 20 \
    --auto-json "docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791/records/seed-$seed/auto-apply.json" \
    --identities-json "docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791/records/seed-$seed/identities-reconcile.json" \
    --finder-imports "docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791/records/seed-$seed/imports.jsonl" \
    --finder-build "v0.60.791.0 (13e70cb42)" --output "/tmp/pd-recount-$seed" || true
done
```

(The runner exits 1 because `auto-apply+reconcile:applied` fails the 0-false-merge target; each receipt is written to
`/tmp/pd-recount-<seed>/receipt.json`.)

## Results at gbrain v0.60.791.0

Measured at gbrain v0.60.791.0
([`13e70cb42`](https://github.com/garrytan/gbrain/tree/13e70cb42366a43d1911a395679742c2de8dcbb7)) from evals commit
`6ef53315a`. Stress rates reflect planted adversarial families, not field prevalence.

### Dev world (seed `20261117`, 2,106 pages)

| Arm | Scope | False-merge rate (designed) | Recall (designed) | Pairwise precision | B-cubed F1 | Cross-type merges |
|---|---|---:|---:|---:|---:|---:|
| `auto-apply:applied` (`dedupe auto --apply`) | People | 5.9% (29/488; CI 4.2%–8.4%) | 6.4% (20/312; CI 4.2%–9.7%) | 40.8% (20/49; CI 28.2%–54.8%) | 0.890 | 0 |
| `reconcile:company-auto-link` (`dedupe reconcile`) | Companies | 0.0% (0/172; CI 0.0%–2.2%) | 13.7% (17/124; CI 8.7%–20.9%) | 100.0% (17/17; CI 81.6%–100.0%) | 0.888 | 0 |
| `auto-apply+reconcile:applied` | Combined | 4.3% (29/676; CI 3.0%–6.1%) | 8.5% (37/436; CI 6.2%–11.5%) | 56.1% (37/66; CI 44.1%–67.4%) | 0.890 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | People | 7.4% (36/488; CI 5.4%–10.0%) | 18.6% (58/312; CI 14.7%–23.3%) | 61.7% (58/94; CI 51.6%–70.9%) | 0.903 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | Companies | 0.0% (0/172; CI 0.0%–2.2%) | 16.9% (21/124; CI 11.4%–24.5%) | 100.0% (21/21; CI 84.5%–100.0%) | 0.892 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | Combined | 5.3% (36/676; CI 3.9%–7.3%) | 18.1% (79/436; CI 14.8%–22.0%) | 68.7% (79/115; CI 59.7%–76.5%) | — | 0 |
| `finder:proposed` (`dedupe --preview` non-conflict) | Combined | 53.3% (360/676; CI 49.5%–57.0%) | 67.2% (293/436; CI 62.7%–71.4%) | 44.7% (293/655; CI 41.0%–48.6%) | — | 0 |

### November 18 counted head-to-head world (seed `1975418963`, 2,106 pages)

| Arm | Scope | False-merge rate (designed) | Recall (designed) | Pairwise precision | B-cubed F1 | Cross-type merges |
|---|---|---:|---:|---:|---:|---:|
| `auto-apply:applied` (`dedupe auto --apply`) | People | 6.1% (30/488; CI 4.3%–8.6%) | 6.4% (20/312; CI 4.2%–9.7%) | 40.0% (20/50; CI 27.6%–53.8%) | 0.890 | 0 |
| `reconcile:company-auto-link` (`dedupe reconcile`) | Companies | 0.0% (0/172; CI 0.0%–2.2%) | 13.7% (17/124; CI 8.7%–20.9%) | 100.0% (17/17; CI 81.6%–100.0%) | 0.888 | 0 |
| `auto-apply+reconcile:applied` | Combined | 4.4% (30/676; CI 3.1%–6.3%) | 8.5% (37/436; CI 6.2%–11.5%) | 55.2% (37/67; CI 43.4%–66.5%) | 0.890 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | People | 7.4% (36/488; CI 5.4%–10.0%) | 18.6% (58/312; CI 14.7%–23.3%) | 61.7% (58/94; CI 51.6%–70.9%) | 0.903 | 0 |
| `finder:auto-link` (`dedupe --preview` clean, reference) | Companies | 0.0% (0/172; CI 0.0%–2.2%) | 16.9% (21/124; CI 11.4%–24.5%) | 100.0% (21/21; CI 84.5%–100.0%) | 0.892 | 0 |

## Why `dedupe auto --apply` behaved this way

Inspecting `gbrain dedupe classes --json` and `node_modules/gbrain/src/core/entities/` pinpointed four concrete
behaviors:

1. **All 52 `C2` cross-source pairs are held by `namesHold()`.** `gbrain dedupe classes` found 665 person pairs on
   seed `20261117` (`C1: 78, C2: 52, C3: 54, C5: 100, C6: 332, C7: 49`, `skipped.copies: 278`) and 666 on seed
   `1975418963` (`C1: 78, C2: 52, C3: 53, C5: 100, C6: 333, C7: 50`, `skipped.copies: 278`). `AUTO_CLASSES` only
   includes `C2` and `C7` (excluding `C1` and `C3`). By definition `C2` holds pairs whose names differ, while
   `namesHold()` (`src/core/entities/evidence/classes.ts`) holds every pair with disagreeing full names unless one title
   looks like a handle (one word, >=3 characters, no digits, not a known given name). As a result, `C2` applied 0 links
   on both worlds, and every cross-source same-person family (`same-exact`, nickname, maiden-name, etc.) had 0 recall.
2. **All 29–30 false merges came from two planted families under `C7`:**
   - **`diff-transitive-chain` (20/40 on both seeds):** `src/core/entities/evidence/people.ts` assigns `C7` to
     same-source pairs sharing an email or phone (broader than `gbrain dedupe --help`, which describes C7 as "same name
     and a shared id"). Its `isRoleHandle` check matches exact local parts in `ROLE_MAILBOXES` (such as `team`), so
     addresses like `team-sato233@...` with `carriers <= 2` are not filtered as role addresses and collapse all 20
     in-source chain pairs.
   - **`diff-shared-github-account` (9/40 on seed `20261117`, 10/40 on seed `1975418963`):** in-source pairs of
     maintainers sharing an organization or release GitHub account with matching names pass C7's guard and collapse.
   - Every true duplicate found by `auto --apply` (20/20 on both seeds) came from `same-within-source`.
3. **`gbrain dedupe reconcile` company auto-linking is conservative and clean, with one JSON output omission.**
   `autoLinkCompanies` (`src/core/entities/company-auto-link.ts`) linked 17 of the 21 `clean` cross-source company
   groups (0 false merges, 100% precision) and skipped the 4 `co-diff-founder-linkedin` pairs whose only shared key was
   a founder's personal LinkedIn `/in/` URL rather than a `/company/` URL or own domain. Note that `runReconcile` in
   `src/commands/dedupe.ts` calls `autoLinkCompanies(engine)` but prints only `reconcileDecisions`'s result when
   `--json` is passed (omitting the `auto` summary that plain text mode prints); the linked groups are visible in
   `gbrain entity-identity-list --json` under `established_by: "dedupe:auto"`.
4. **Disk mutation side effect on `--db-only` brains.** Even when initialized with `--db-only`, `gbrain dedupe auto
   --apply` writes `merged_into`, `dedupe_collapse`, and `trust_tier: agent_written` into retired source Markdown files
   on disk. Any harness reusing a world directory across adapters must copy the world first.

## Keyless verification of `eval/adapters/er-h2h/dedupe_arm.py`

To verify that the Python `dedupe` baseline adapter runs cleanly without API keys or missing packages, we ran
`eval/adapters/er-h2h/dedupe_arm.py` (`dedupe 3.0.3`) on an unmutated copy of dev world `20261117`, trained on
held-out seed `20261118` with `--label-budget 100`:

```bash
env -i PATH="$PATH" HOME="$HOME" uv run --project eval/adapters/er-h2h python \
  eval/adapters/er-h2h/dedupe_arm.py \
  --config eval/adapters/er-h2h/configs/<dedupe-default|dedupe-tuned>.json \
  --entity <people|companies> \
  --world <dev-world-20261117-dir> \
  --held-out <held-out-20261118-dir> \
  --labels <held-out-labels.json> \
  --out-file <out.json> \
  --label-budget 100 --seed <1|2>
```

These are dev-seed adapter verification runs, not a counted head-to-head comparison. Each run's predicted groups and
run log are committed under `records/er-h2h/` and scored directly by `person-dedupe`'s `scoreGroups` (scores persisted
in [summary.json](2026-12-01-dedupe-auto-apply-v060791/summary.json)):

| Config | Entity | Seed | Labels asked (match / distinct) | Threshold | Train / score | Dev false-merge rate | Dev recall (designed) | Dev precision | Dev B-cubed F1 | Record |
|---|---|---:|---|---:|---:|---:|---:|---:|---:|---|
| `dedupe-default` | `people` | 1 | 23 (10 / 13) | 0.50 | 8.34 s / 0.11 s | 4.3% (21/488) | 64.1% (200/312) | 90.5% (200/221) | 0.957 | [groups](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/people-default-s1.json), [log](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/people-default-s1.run.json) |
| `dedupe-default` | `people` | 2 | 21 (10 / 11) | 0.50 | 8.94 s / 0.10 s | 0.6% (3/488) | 57.7% (180/312) | 98.4% (180/183) | 0.955 | [groups](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/people-default-s2.json), [log](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/people-default-s2.run.json) |
| `dedupe-tuned` | `people` | 1 | 100 (50 / 50) | 0.45 | 8.38 s / 0.53 s | 10.5% (51/488) | 80.4% (251/312) | 83.1% (251/302) | 0.964 | [groups](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/people-tuned-s1.json), [log](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/people-tuned-s1.run.json) |
| `dedupe-default` | `companies` | 1 | 21 (11 / 10) | 0.50 | 2.69 s / 0.40 s | 1.7% (3/172) | 83.9% (104/124) | 96.3% (104/108) | 0.977 | [groups](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/companies-default-s1.json), [log](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/companies-default-s1.run.json) |
| `dedupe-tuned` | `companies` | 1 | 100 (47 / 53) | 0.55 | 5.45 s / 0.30 s | 0.0% (0/172) | 88.7% (110/124) | 100.0% (110/110) | 0.987 | [groups](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/companies-tuned-s1.json), [log](2026-12-01-dedupe-auto-apply-v060791/records/er-h2h/companies-tuned-s1.run.json) |

All five runs exited 0 and produced valid tier outputs scored directly by `person-dedupe`'s `scoreGroups`. Note: running
`dedupe_arm.py` on a directory that `gbrain dedupe auto --apply` had mutated in place failed with `BlockingError`; using
a clean unmutated copy resolved it completely.

## Disclosures

gbrain is Garry Tan's own project.
