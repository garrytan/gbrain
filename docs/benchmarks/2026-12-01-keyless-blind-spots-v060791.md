# gbrain's people undo and Rust swap plan pass every keyless check at v0.60.791.0

- **We learned that all three gaps found at v0.60.787.0 are fixed at v0.60.791.0.** Merging a people candidate into a
  page you curate and undoing it now leaves the owner page at `operator_curated`, with no pending trust proposal, no
  rewritten body and no changed tag source (15 of 15 round trips clean across 3 seeded brains). You can undo any people
  candidate action without repairing the owner page afterward.
- **We learned that gbrain's Rust engine swap plan now refuses every adversarial case we throw at it, including 11 new
  write-loss and build-upgrade cases at the plan layer.** Across 2 passing controls and 80 adversarial cases (50 in the
  readiness evaluator and 30 real shadow-directory fixtures through `planEngineSwap`), both controls read READY and 0
  of 80 adversarial cases read READY. That covers a stopped follower, a store needing a reseed, negative or out-of-range
  counts, lost write windows, crashed short serve sessions, unfinished reconcile repairs, and a running binary upgraded
  before epoch rotation.
- **Both checks now block pull requests in CI.** Because every preregistered safety contract and utility floor passed
  cleanly on v0.60.791.0 without changing any frozen rule value, `people-merge-round-trip` and `swap-plan-adversary`
  moved from `report-only` (held) to `gate` in [`eval/registry.ts`](../../eval/registry.ts).

Both checks need no API key and finish in about 21 seconds together through `eval/runner/all.ts`. This follows the
[November 29 baseline report](2026-11-29-keyless-blind-spots.md) at v0.60.787.0, where the three gaps were first found
and sent to gbrain (`garrytan/gbrain#10721`, commit `85dac65df`).

## Results at v0.60.791.0

Measured on gbrain v0.60.791.0
([`13e70cb42`](https://github.com/garrytan/gbrain/tree/13e70cb42366a43d1911a395679742c2de8dcbb7)), receipts in
[2026-12-01-keyless-blind-spots-v060791/](2026-12-01-keyless-blind-spots-v060791/), run with clean trees
(`dirty: false`): `people-merge-round-trip` from evals commit `6ef53315a` and `swap-plan-adversary` from `165ae4bad`.

### People round trips (`people-merge-round-trip`)

All 15 round trips across dev seeds 1 to 3 succeeded and came back clean on every safety contract and exploratory check.

| Round trip | Effective | Facts | Links | Timeline | Aliases | Tags | Decisions | Pages changed | Tier lowered | Proposals left | Orphans | Edits lost | Privacy leaks | Tag source changed |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `create_undo` (new person page) | 3/3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `into_undo` (merge into owner page) | 3/3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `into_edit_undo` (merge, owner edits, undo) | 3/3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `hold_undo` (hold mixed name, forget) | 3/3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `reject_undo` (reject mention, forget) | 3/3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

At v0.60.787.0, `into_undo` and `into_edit_undo` failed on all 6 runs (6 pages changed, 6 trust tiers lowered, 6
pending `lower_page` trust proposals left, 6 derived links added, 6 tag sources changed). At v0.60.791.0, all six
counts are 0, and every world-scoped remote search and page read stayed at 0 canary leaks.

### Rust swap plan adversary (`swap-plan-adversary`)

Both passing controls read READY, and 80 of 80 adversarial cases were refused or read NOT READY.

| Layer | Controls READY | Adversarial READY | Refused / NOT READY | Change from v0.60.787.0 |
|---|---:|---:|---:|---|
| Evaluator (`evaluateReadiness`) | 1/1 | 0/50 | 50/50 | 13 prior failures fixed (E30–E41, E46) |
| Plan (`planEngineSwap`) | 1/1 | 0/30 | 30/30 | 3 prior failures fixed (P12–P14) + 11 new cases (P20–P30) added |
| Combined | 2/2 | 0/80 | 80/80 | 16/69 READY -> 0/80 READY |

Note that v0.60.791.0 also updated gbrain's temporary shadow override (`c1-dec1-swap` in
`src/core/engine-swap/policy.ts`, `garrytan/gbrain#10726`) to a 2-day window through 2026-12-13 PST
(`2026-12-14T08:00:00.000Z`). The evaluator layer runs at `2026-12-20T00:00:00Z`, past that expiry, so it still tests
the permanent 14-day policy.

### New plan-layer write-loss and build-upgrade cases (P20–P30)

The November 29 catalog covered lost write windows and unresolved replays only at the evaluator layer (E27–E29), because
no plan-layer fixture wrote those files under `GBRAIN_HOME`. In addition, v0.60.791.0 added short-serve-session write
recovery (`garrytan/gbrain#10673`), running-binary epoch matching (`garrytan/gbrain#10743`), and interrupted reconcile
recovery (`garrytan/gbrain#10730`). We expanded the plan-layer fixtures in
[`eval/generators/swap-plan-adversary-cases.ts`](../../eval/generators/swap-plan-adversary-cases.ts) and
[`eval/runner/swap-plan-adversary.ts`](../../eval/runner/swap-plan-adversary.ts) with 11 real-file cases ahead of the
override expiry:

| Case | Class | Shadow artifact written under `GBRAIN_HOME` | Verdict | Failing criteria |
|---|---|---|---|---|
| P20 | `write_loss` | `write-comparisons.json` tally with `uncomparable_by_reason.write_window_lost: 1` | NOT READY | `5:missing` |
| P21 | `write_loss` | `write-owed.window-lost-s1.json` window-blocker tombstone beside a clean tally | NOT READY | `5:missing` |
| P22 | `write_loss` | `write-pending.s1.json` marker from a serving process | NOT READY | `5:missing` |
| P23 | `write_loss` | Unsettled `write-owed.s1.json` from a short serve session | NOT READY | `5:missing` |
| P24 | `write_loss` | `write-owed.s1.json` crashed inside an open `v: 2` flush window (`open_until`) | NOT READY | `5:missing` |
| P25 | `write_loss` | Orphaned `write-sent.s1.json` receipt from a short serve session | NOT READY | `5:missing` |
| P26 | `write_loss` | Unfolded `write-lost.999999.jsonl` file from a short serve session | NOT READY | `5:missing` |
| P27 | `write_loss` | `write-comparisons.json` tally with `in_flight: [42]` | NOT READY | `5:missing` |
| P28 | `write_loss` | `write_samples_unrecorded` fault appended to the current epoch's ledger | NOT READY | `5:missing` |
| P29 | `write_loss` | Unfinished repair in `reconcile/progress.json` | NOT READY | `1:fail, 11:fail` |
| P30 | `epoch` | Running binary addon hash changed before a child rotated the evidence epoch | NOT READY | `1:missing, 5:missing, 7:missing, 10:fail` |

## How the runner was updated

At v0.60.791.0, `readEpochState` (`src/shadow/evidence-epoch.ts`) verifies that the current epoch manifest matches the
running build's `runningEpochInputs`; without a loaded Rust addon, `readEpochState` returns `absent`. In
[`eval/runner/swap-plan-adversary.ts`](../../eval/runner/swap-plan-adversary.ts), the plan layer now:

1. Registers synthetic running-build inputs via gbrain's `setRunningInputsForTests` during plan fixture evaluation (and
   clears them in a `finally` block), allowing `P00` to match its written epoch and `P30` to test a real build-upgrade
   mismatch before rotation.
2. Writes a real passing `write-comparisons.json` tally in the base fixture and exercises `P20`–`P29` by writing real
   files into the shadow directory under a fresh `GBRAIN_HOME`.
3. Passes a virtual `clock` and `sleep` to `planEngineSwap` so the `SWAP_SETTLE_WAIT_MS` settle step executes
   deterministically without real-time waiting.

What this still does not cover: running an actual engine swap, loading the native Rust addon binary, Postgres primaries,
or confirming that a READY brain has zero bugs after swapping.

## Blocking status in CI

Both categories run in the keyless CI tier on every pull request (`bun eval/runner/all.ts --only people-merge-round-trip,swap-plan-adversary`:
`swap-plan-adversary` 4 s, `safety 1/1, quality 1/1`; `people-merge-round-trip` 17 s, `safety 12/12, quality 1/1`).
Their held flags have been removed in [`eval/registry.ts`](../../eval/registry.ts) with every frozen rule unchanged,
and `people-merge-round-trip-1`, `swap-plan-adversary-1`, and `swap-plan-adversary-2` are marked fixed in the
[bug ledger](2026-10-01-wave-bugs.md) at `garrytan/gbrain#10721` (`85dac65df`).

## Disclosures

gbrain is Garry Tan's own project.
