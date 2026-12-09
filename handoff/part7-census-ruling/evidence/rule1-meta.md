# RULE1 metadata and chronicle SQL alignment

## Scope and source

Approved corrective task `EMBER-part7-census-ruling`, cases A1 and B2/B3/B4 only. Production source was aligned to the exact SQL layouts and binds from master `d4ea2d097a`:

- A1: `listLinkPageMetadataForSlugs` uses master’s eight attendance metadata fields, `LEFT JOIN LATERAL` aliases aggregation, projection order, predicate spacing, and `ORDER BY p.slug`.
- B2/B3/B4: `readChronicleBackfillBatch` preserves the current rederive, quarantine, and archived-source guards, but places them before type/pattern, source/since, and cursor predicates as master does. The tested bind arrays are unchanged:
  - default: `[types, slugPatterns, extractorVersion, afterId]`
  - sources-since: `[types, slugPatterns, extractorVersion, sourceIds, since, afterId]`
  - source: `[types, slugPatterns, extractorVersion, sourceId, afterId]`

`LinkPageMetadataRow` now types all eight master metadata fields. The Rust store already returned them; its typed TypeScript binding now serves both metadata reads.

## Fail-first and restoration evidence

All logs are under `/var/tmp`, as requested.

| Step | Result | Log |
|---|---:|---|
| Existing production baseline pins | red: 4 assertions | `/var/tmp/part7-meta-red.log` |
| Dedicated literal master pin before port | red: A1, B2, B3, B4 | `/var/tmp/part7-meta-own-red.log` |
| Dedicated pin after port | green: 4 pass | `/var/tmp/part7-meta-own-green.log` |
| Temporarily reverse-applied only production port | red: A1, B2, B3, B4 | `/var/tmp/part7-meta-revert-red.log` |
| Restored production port | green: 4 pass | `/var/tmp/part7-meta-restored-green.log` |
| Final dedicated pin | green: 4 pass | `/var/tmp/part7-meta-final-green.log` |
| Reverse only `cli-reads-import.ts` | red: A1, 0 pass / 1 fail | `/var/tmp/part7-meta-metadata-revert-red.log` |
| Reverse only `chronicle-reads.ts` | red: B2/B3/B4, 0 pass / 3 fail | `/var/tmp/part7-meta-chronicle-revert-red.log` |
| Restore both single-file reversions | green: 4 pass | `/var/tmp/part7-meta-per-file-restored-green.log` |

## Residual prerequisite-owned fixture

`test/engine-sql-caller-raw-sql-pins.test.ts` remains untouched. Its A1 fixture is at current lines 4369–4374 and its B2/B3/B4 fixtures begin at current lines 4415–4443. The real part6 owner head, `origin/vorflux/part6-6.1-6.8@9bf4a4971d7dbb3de785ccae00849edf57972713`, contains the same old A1 fixture at lines 4086–4091 and B fixtures beginning at lines 4124–4152. Therefore the four broad failures are HELD prerequisite fixture failures, not a reason to edit that owned file or any golden/`BASE_SQL` helper. The post-port shared-suite output remains at `/var/tmp/part7-meta-shared-pin-green.log`; its filename is historical and its contents record the expected red result.

## Additional checks

- `bun run typecheck`: pass — `/var/tmp/part7-meta-typecheck-final.log`
- `CARGO_TARGET_DIR=/var/tmp/cargo-part7-withdrawals cargo check -p gbrain-store`: pass, one pre-existing dead-code warning — `/var/tmp/part7-meta-cargo-check.log`
- `git diff --check`: pass.

No prerequisite golden, `BASE_SQL` helper, held fence, matcher11227, part6 file, PR, CI, bot contact, push, release gate, or full gate was changed or run.
