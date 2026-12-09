# 5b-02 integration handoff: remember publication and effect completion

## Identity and correction state

- Branch: `vorflux/part5b-c1a-s2` (local only; do not push)
- Base: `51fe4d369b51d9c2c51132bb19cc2054925260bb`
- Previous slice commits:
  1. `bcd5e7f8ca` — Move remember publication and effect completion statements behind typed engine members
  2. `42456c4cc0` — Add parity coverage for typed persistence members
  3. `e4e10ecbed` — Classify new typed persistence engine members
  4. `2574a0b687` — Exercise populated Rust noop embedding settlement
- Consumer-registry corrections: `b269980572438baeaefee90c4d98eed60b6de39f` — Refuse unsupported Rust consumer registry operations; `bfc99a450abef88cdbece3be492b89151f491c65` — Keep consumer registry off the engine surface.

## Member routes and caller migration

| Member(s) | SQL/shared route | Rust route | Callers switched |
|---|---|---|---|
| `advanceEffectRow`, `retryEffectRow`, `retryBusyEffectRow`, `requeueEffectRow`, `parkEffectRow`, `readMirrorGateRows` | `engine-sql/persistence-effect-worker.ts` | `store-members/effect-worker.ts` using common `settleEffect` | `persistence/effect-journal.ts` |
| `selectClaimableEffect`, `listEffectRecoveries` | `engine-sql/persistence-effect-scans.ts` | `store-members/effect-worker.ts` | `persistence/effect-journal.ts`, `persistence/effect-recovery-scan.ts` |
| `probeNoopEmbeddingSettle`, `lockNoopEmbeddingWindow`, `readNoopEmbeddingCandidates`, `settleNoopEmbeddingRows` | `engine-sql/persistence-embedding-noop-settle.ts` | `store-members/noop-settle.ts` | `persistence/embedding-noop-settle.ts` |
| `probeLiveConsumerRows`, `renewConsumerRow`, `deleteConsumerRow` | `engine-sql/persistence-claims.ts` | no native route: exact typed `engine_capability_missing` refusal | `persistence/consumer-heartbeat.ts` |
| `maxFenceRowNum` | `engine-sql/facts-cycle.ts` | `store-members/facts-cycle.ts` | fence append, relink publishing, facts preparation |
| `readStoredPageTier` | `engine-sql/write-guards.ts` | `store-members/write-guards.ts` | `trust/page-write.ts` and bounded preparation reads |

There are 14 served native typed members in this slice. The SQL consumer members remain public and useful to SQL backends, but are named Rust gaps rather than populated parity.

## Consumer registry decision and evidence

The Rust store has no `persistence_consumers` storage or live consumer registry. Evidence:

1. `rust/crates/gbrain-store/src/persistence/worktree_admission.rs:12-13` records that `persistence_consumers` stays empty and renewal writes nothing.
2. `rust/crates/gbrain-store/src/persistence/housekeeping.rs:5-6` records that native Rust has no `persistence_consumers` rows.
3. Native source has completion stamps such as `consumer_version` and `consumer_host_id`, but no consumer-row storage or live registry.

Owner ruling `EMBER-5b-consumer-gaps` therefore applies: empty probe/no-op renewal/delete stubs are not valid populated parity. The correction removes all three stubs from `store-members/persistence.ts`, which makes the standard member table refuse them before any operation runs.

The three named C1a gaps are recorded in `internal/docs/research/rust-engine/c1a-gaps.tsv`, each with owner line exactly. They remain historical Rule409 names, not public `BrainEngine` members; the legacy callers reject through `requireLegacyPart5Sql` before their raw SQL runs:

`consumer registry: later 5b slice, not C1a`

No consumer storage was built.

## Consumer refusal proof

`test/consumer-registry-refusal.test.ts` pins all three Rust legacy-path refusals. It requires:

- `code: engine_capability_missing`
- `reason: raw_sql`
- exact detail `member=<name> capability=raw_sql outcome=none written=nothing` for each of `probeLiveConsumerRows`, `renewConsumerRow`, and `deleteConsumerRow`

The probe test invokes the actual heartbeat legacy caller; renewal and deletion use the same `requireLegacyPart5Sql` boundary that guards their caller paths. The focused test passes alongside the strict Rule409 absence test.

The old `consumer-rows.test.ts` claimed populated parity and is deleted. The old parity-directory refusal test and its coverage family were removed because none of these names is now a public `BrainEngine` method. The historical fixture restores all three names and Rule409 keeps them absent without an exemption. `coverage.tsv` no longer lists them as served or refused engine members.

## Populated Rust no-op embedding proof

The earlier populated fixture stopped at public `engine.insertPublicationEffects`, which Rust intentionally refuses. It was corrected without exposing that public member:

- SQL fixtures call `engine.insertPublicationEffects(publication)`.
- Rust fixture seeds with existing native `RustEngine.openStore('probeNoopEmbeddingSettle').brain.insertPublicationEffects(publication)`.
- Existing native support is exposed in `rust/crates/gbrain-napi/src/families/journal.rs:365-378` and writes in `rust/crates/gbrain-store/src/persistence/effects.rs:538-540`.

Final embedding-noop result: PGLite 2 served, Postgres 2 served, Rust 2 equal to PGLite; 2 pass, 0 fail. `readNoopEmbeddingCandidates` intentionally refuses non-`embedding` vector columns; that is an input constraint, not a named gap.

## Baselines, pins, and generated outputs

- `scripts/engine-raw-sql-baseline.tsv`: lower-only raw SQL counts after migrations (including consumer-heartbeat SQL caller migration, which remains valid on SQL backends).
- `scripts/chunk-visibility-baseline.tsv`: removed stale embedding-noop allowance.
- `scripts/silent-read-catches-baseline.tsv`: documented two best-effort consumer heartbeat stop-cleanup catches.
- `test/fixtures/rule409-historical-surface.json`: restores consumer trio only; count changes 399 to 402.
- `test/part5-rule409-surface-absence.test.ts`: strict absence check retained; fixture size is 402 after restoring the three names.
- `test/postgres-unit-arms.txt`: removes both old consumer parity and public-member refusal parity tests.
- `test/engine-parity/coverage.ts` and `coverage.tsv`: remove all consumer public-member coverage, leaving 803/1043 covered methods.
- `src/shadow/adapter-digests.generated.ts` and `internal/docs/designs/rust-engine/status.md`: regenerated; Rust has 737 served members, 307 refusals, and 1045 total public members.
- `changelog.d/part5-master-cut-02.md`: now states consumer registry operations remain explicit Rust refusals until later native storage.

## First failures and fixes

1. The initial correction incorrectly published consumer operations on `BrainEngine` and exempted their restored historical names from Rule409.
2. The follow-up removes that public surface, facade forwarding, typed SQL helper exports, coverage family, and caller migration. It restores base raw SQL through `requireLegacyPart5Sql` for these three paths only.
3. The final pin asserts the legacy `raw_sql` capability, exact member, and no-write outcome. The strict Rule409 check has no exemption.
4. Regenerated status/digest files now reflect removal of the three public members rather than a new Rust capability classification.

## Correction checks

Passing after the correction:

- strict legacy consumer refusal, Rule409, engine surface, and parity coverage pins: 21 pass, 0 fail
- restored consumer caller tests plus legacy refusal: 41 pass, 0 fail
- raw-SQL ratchet, silent-read, and chunk-visibility guards
- `bun run regen:all`
- bounded-heap TypeScript typecheck: `NODE_OPTIONS=--max-old-space-size=4096 ... bun run typecheck`

No full `verify` was run for this correction.

A known unrelated standalone `test/rust-engine-member-access.test.ts` stale-entry failure remains outside this correction.
