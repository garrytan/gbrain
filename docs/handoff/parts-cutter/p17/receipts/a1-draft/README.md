# P17 A1 accounting draft

Frozen approved plan: `p17-second-lane.frozen.md`

## Modes

Owner-only comparison rejects a candidate that changes any placement outside the supplied move TSV:

```sh
bun p17_a1.ts \
  --repo /code/garrytan/gbrain \
  --baseline /var/tmp/p17-a1-tool/p16.3-cut-plan.json \
  --candidate /var/tmp/p17-owner-final-plan.json \
  --moves /var/tmp/p17-owner-moves.tsv \
  --out /var/tmp/p17-a1-tool/p17-a1-owner-result.json
```

Single-plan reporting accepts a frozen current plan without comparing it to the owner TSV:

```sh
bun p17_a1.ts \
  --repo /code/garrytan/gbrain \
  --single-plan docs/handoff/parts-cutter/cut-plan.json \
  --out /var/tmp/p17-a1-tool/p17-a1-current-plan-result.json
```

## Important scope limit

Both modes report `mapped-placement-only` A1. They use the canonical whole-file and hub-unit formula for placements, but deliberately exclude source-path override text. Existing and future overrides can change source A1 at their cut — including `scripts/sharding.ts`, pool-weight metadata, and page-body baseline source paths. Therefore, neither report is current overall A1 and neither supplies an overall A1-cap verdict. The JSON enumerates excluded source-path override rows.

The plan mapping check is named `finalPlanSourceCoverageMissing`. It only proves every changed source unit has a plan mapping; it does not prove final-cut byte identity. The official materialized-cut receipt remains the byte-identity evidence.

## Owner-draft mapped-placement result

- 19 owner moves: 167 mapped A1 move from 9.3 to 8.7.
- Mapped placement: 8.1–8.7 +167; 9.1–9.4 −237; total −70.
- The −70 is a mapping effect from hubifying prior whole files: server −51, election −12, client −7.
- Raw additions remain unmeasured: their definition requires materialized merged-PR end trees. No raw threshold conclusion is authorized.
