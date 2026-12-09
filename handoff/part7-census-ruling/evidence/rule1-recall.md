# RULE1 recall evidence — F22/23, G26/27, H30–34

## Outcome

Ported the exact master candidate-pool layout from `d4ea2d097a` into the typed recall members:

- `listSlotRows` now filters input slots to the authorized source set, materializes the bounded source/entity candidates before the shared pool policy, and preserves the master bind order.
- `listCallOffCueFacts` does the same for authorized source/entity pairs, including the master candidate CTE and regex/pair/source/entity/depth bind order.
- `listNearestFacts` keeps the current prerequisite-owned ANN inner/outer wrapper and HNSW behavior, while restoring master `f.value` projection in both the inner and outer row shapes.
- Native recall rows now add `value` to the recall-only projection, preserving typed/native result parity without broadening other fact-pool members.

No prerequisite ANN wrapper, BASE_SQL/golden, held matcher11227 integration, or part6-owned behavior changed.

## Independent pin

`test/facts-recall-master-candidate-pin.test.ts` is an own-case fake-Postgres pin. It asserts the master candidate CTE layout, source filtering, projection order, and ordered binds for slots/cues; it also asserts the retained ANN wrapper and value projection for nearest facts.

## Fail-first / revert evidence

Logs are under `/var/tmp` (no `/tmp` used):

| Stage | Command | Result |
|---|---|---|
| Fail first | `bun test test/facts-recall-master-candidate-pin.test.ts` | RED: 0 pass / 2 fail. The pre-port slot/cue readers had no `WITH cand AS MATERIALIZED`; nearest rows omitted `f.value`. `/var/tmp/part7-recall-red.log` |
| Port green | `bun test test/facts-recall-master-candidate-pin.test.ts` | GREEN: 2 pass / 0 fail. `/var/tmp/part7-recall-green.log` |
| Temporary source revert | restored `src/core/engine-sql/facts-recall.ts` and `facts-trust.ts` to `HEAD`, ran the same pin, then restored the port | RED: 0 pass / 2 fail. `/var/tmp/part7-recall-revert-red.log` |
| Restored source | `bun test test/facts-recall-master-candidate-pin.test.ts` | GREEN: 2 pass / 0 fail. `/var/tmp/part7-recall-restored-green.log` |

## Focused validation

- `bun test test/fact-relevance-entity-first.test.ts`: 4 pass / 0 fail.
- `CARGO_TARGET_DIR=/var/tmp/cargo-part7-withdrawals cargo test -p gbrain-store --test facts_trust`: 13 pass / 0 fail (one existing dead-code warning for `fact_fingerprint_v2`).
- `rustfmt --edition 2024 --check rust/crates/gbrain-store/src/facts/recall.rs`: pass.
- `bun build --no-bundle --target bun src/core/engine-sql/facts-recall.ts --outdir /var/tmp/part7-recall-build`: pass.
- `git diff --check`: pass.

The broad legacy `test/facts-rest-sites-sql-pin.test.ts` remains red (50 pass / 13 fail). Its legacy goldens deliberately do not include the master candidate CTE/value projection and also retain prerequisite-owned privacy/ANN expected text; they were not edited under this ruling.

## Commit

`2579cf868ddb63d7c486c0d2293e89535bec9964` — `Restore master recall candidate reads`

## Not verified

The engine-parity file could not load in this isolated worktree because the shared dependency directory lacks `@gskills/core/resolver/frontmatter`; Bun stopped before test collection. This is an environment/dependency issue, not a test assertion failure.
