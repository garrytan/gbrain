# EMBER-p8-temporal-pin-1 evidence

Branch `vorflux/part8-temporal-pin` = **e1931845c3**, parent **ed9c27411a** (batch3). One commit, test-only:
`test/engine-parity/link-temporal-read.test.ts` (new) and `test/engine-parity/coverage.tsv` (getLinks 18->19, getBacklinks 10->11). No source change.

## Finding: the refusal row is not red on any part 8 head

- `test/rust-engine-private-reads.test.ts:171` (`rust.getBacklinks(OPEN, { temporal: { mode: 'present' } })` expects engine_capability_missing "option temporal") passes at ed9c27411a: 104 pass / 0 fail (`logs/probe-b3head-addon.log`, `logs/private-reads-tp.log`).
- Reason: **59c1db8569** ("a link read with an unknown temporal field refuses with a typed capability error again") landed after db71e0ae29. It refuses in TS before the store call, at `src/core/rust-engine/store-members/links.ts:55` (`TEMPORAL_FIELDS` at :43).
- Red reproduced at 59c1db8569^ = **80a31c47f4**: 102 pass / 1 fail, invalid_argument "getBacklinks options: unknown field `mode`, expected one of ..." (`logs/private-reads-59p.log`). This is the exact count Ember saw.
- Green at 59c1db8569: 103 / 0 (`logs/private-reads-59c.log`).
- 59c1db8569 is an ancestor of every part 8 head (61c3dabfd3, 7cae05f87a, ed9c27411a, 8c889ddcd7, 633e8c4f0e, c4d207b546, 96d5a87a98, 49bac022bc, 719e8d859c). Refs with db71e0ae29 but not 59c1db8569 (where the red shows): c1-journal a4080377e1, c1-journal-handoff-20261213, part8-evidence-7..10, part8-g540, part8-handoff-4/5/6, part8-item8, part8-p11466-wip, part8-prepguard, part8-sof, part8-stubfix, part8-stubfix2-wip, part8-w82fix, part8-w82merge2-wip, part8-w85merge-wip, part9-astra2-reds, part9-handoff-3.
- The row is kept unchanged (decision for Ember).

## Proof (addon built from the wt-tp tree at ed9c27411a, `logs/addon-build.log`)

| Check | Result | Log |
|---|---|---|
| New parity file, 3 engines | 4/0; rust arm 2 equal, 0 refused | `logs/parity-new.log` |
| New + derived-link-options + chunk-safe-fence | 22/0; rust 2+12+4 equal, 0 refused | `logs/parity-3files.log` |
| private-reads at e1931845c3 tree | 104/0 | `logs/private-reads-final.log` |
| search-privacy + rust-engine-store (item 5 pins) | 64/0 | `logs/item5-stale-pins.log` |
| tsc | rc 0 | `logs/tsc.log` |
| check:regen-all | rc 0 | `logs/regen-all.log` |
| coverage check | rc 0 | `logs/coverage-check.log` |
| Mutation: Rust member stops annotating | 1/3 red (both parity cases + tally) | `logs/mutation-no-annotation.log` |
| Mutation: remove links.ts:55 refusal | 3/1 red (unknown-field pin) | `logs/mutation-no-temporal-refusal.log` |

Mutations were applied to the working tree only and restored with `git checkout -- <file>`.

## Item 4: `{ temporal: { mode: 'present' } }` per engine

- PGLite and Postgres: read as `{}` (status live, asOf today) and annotate; bytes equal to `{ temporal: {} }`.
- Rust: engine_capability_missing "option temporal", before any store call (links.ts:55).
- Served callers: none can pass an unknown key.
  - MCP/CLI get_links, get_backlinks: `src/core/ops/links.ts:325` `resolveEdgeTemporal` -> `parseTemporalParams` (`src/core/link-validity.ts:454-471`) copies only status, as_of, during; adds disabled (`src/core/ops/edge-temporal.ts:29-37`).
  - Identity union: `src/core/entity-identity.ts:368` forwards that same scope.
  - Entity card: `src/core/verbs/entity-card.ts:652` passes `{ status: 'all' }`.
  - CLI direct reads: `src/commands/enrich.ts:373`, `src/commands/migrate-engine.ts:443` pass no temporal.
  - Import/extract: `temporal: true` at extract.ts:2028, :2292, sweep.ts:471, link-reconciliation.ts:167, links-preparation.ts:149 is a link-extraction flag, not a getLinks scope.

## Item 5: other refusal pins made stale by db71e0ae29

- temporal on getLinks/getBacklinks: only `test/rust-engine-private-reads.test.ts:171`. Not stale (pins 59c1db8569); passes.
- requireSafeChunks on getChunks: no refusal pin exists. The pins at `test/engine-parity/search-privacy.test.ts:340-341, :379, :381` are for getChunkPage/getChunkWindows, which db71 did not change (`chunk-queries.ts:30, :47` still do not take the option). They pass. `test/rust-engine-store.test.ts:175` pins an unknown getChunks option; passes.
- Derived-link options (lineGrammar, wanted, temporalBody): no refusal pin remains; `test/engine-parity/derived-link-options.test.ts:201-204` pins refused 0 and passes. `test/engine-swap-cli.test.ts:226` names replaceDerivedLinks as not compared by the shadow write comparer; that is not a Rust store refusal.
- Nothing failed today, so nothing else was changed.
