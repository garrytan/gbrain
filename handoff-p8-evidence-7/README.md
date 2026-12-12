# Part 8 evidence for checkpoint e046d2830d (item 7 and EMBER-c1-unit4-p8-1)

Evidence branch only. Never merge it. Base: e046d2830d (accepted checkpoint, ruling EMBER-p8-ckpt7-1).

All runs use `pt.sh` (PGLite, Postgres on a local Docker cluster, and the Rust arm with
`GBRAIN_TEST_RUST_ARM=1`, `GBRAIN_TEST_RUST_ADDON_REQUIRED=1`).
Addons: `addon-base` = built from the 76ff565473 Rust source; `addon-links1` = built from the db71e0ae29 Rust source
(the Rust source is unchanged from db71e0ae29 to e046d2830d).

## Item 7: derived-link options (test/engine-parity/derived-link-options.test.ts, "DLO")

| Log | Source | Test | Result |
|---|---|---|---|
| logs/DLO-red.log | a4b21b4222 (76ff565473 source + red test), addon-base | original red test | 8 pass / 3 fail; Rust 0 equal, 8 refused |
| logs/DLO-revert-red2.log | 76ff565473 TS source, addon-base | CHANGED test (readBack compares temporal status, stints, first_start, retired) | 8 pass / 3 fail; Rust 0 equal, 8 refused |
| logs/DLO-revert-red.log | 76ff565473 TS source, addon-base | original red test | 8 pass / 3 fail; Rust 0 equal, 8 refused |
| logs/DLO-green.log | db71e0ae29, addon-links1 | original red test | 11 pass / 0 fail; Rust 10 equal, 0 refused, 0 diverged |
| logs/DLO-green2.log | db71e0ae29, addon-links1 | CHANGED test | 11 pass / 0 fail; Rust 10 equal, 0 refused, 0 diverged |
| logs/IMP-green.log | db71e0ae29, addon-links1 | import-command.test.ts (unchanged) | 9 pass / 0 fail; Rust 4 equal, 0 refused (pin {4,0,0}) |
| logs/IMP-revert-red.log | 76ff565473 TS source, addon-base | import-command.test.ts | 8 pass / 1 fail; Rust 1 equal, 3 refused |

Every green log covers the 3 arms (each case runs on PGLite, Postgres and Rust).

### Per-option mutation-reds (changed test, db71e0ae29, addon-links1; one source line mutated, then restored)

| Log | Mutation | Result |
|---|---|---|
| logs/MUT-temporal-read.log | links.ts: getLinks/getBacklinks no longer accept `temporal` | 10 pass / 1 fail; Rust 0 equal, 10 refused |
| logs/MUT-temporal-annotate.log | links.ts: `finishTemporal` returns rows without `annotateTemporalRow` | 3 pass / 8 fail |
| logs/MUT-generation-check.log | link-queries.ts: `throw new DerivedLinkSettingsChangedError()` -> `void 0` | 8 pass / 3 fail |
| logs/MUT-temporal-write.log | link-queries.ts: items pushed without their `temporal` payload | 5 pass / 6 fail |
| logs/MUT-wanted.log | link-queries.ts: `wanted: wantedRows(options.wanted)` -> `wanted: undefined` | 7 pass / 4 fail |
| logs/MUT-caller-snapshot.log | link-queries.ts: a caller `origin.snapshot` is replaced with `null` | 9 pass / 2 fail |
| logs/MUT-inline-ranges.log | link-queries.ts: `lineGrammar.effectiveRanges` negated | 8 pass / 3 fail |

## Item 7: getChunks requireSafeChunks (test/engine-parity/chunk-safe-fence.test.ts, "CSF")

| Log | Source | Result |
|---|---|---|
| logs/CSF-red.log | db71e0ae29 Rust, TS before the chunks.ts change; new case and pin | 4 pass / 1 fail; Rust 3 equal, 1 refused |
| logs/CSF-green.log | db71e0ae29, addon-links1 | 5 pass / 0 fail; Rust 4 equal, 0 refused (pin {4,0,0}) |
| logs/CSF-revert-red.log | 76ff565473 TS source, addon-base, new test | 4 pass / 1 fail; Rust 3 equal, 1 refused |

## EMBER-c1-unit4-p8-1

| Log | What | Result |
|---|---|---|
| logs/sfp-red.log | shadow-follow-producer.test.ts at db71e0ae29 (test unchanged) | 89 pass / 2 fail |
| logs/sfp-green.log | after b4fb8d94f2 (+ part7-track2-write-classification.test.ts) | 92 pass / 0 fail |
| logs/SFP-MUT-unmapped-first.log | remove the `UNMAPPED_WRITE_MEMBERS` check in `memberKind` | 89 pass / 2 fail |
| logs/SFP-MUT-readonly-four.log | remove the four new read-only members | 90 pass / 1 fail |
| logs/nag-red.log | mcp-backup-nag.serial.test.ts at db71e0ae29 | 12 pass / 2 fail |
| logs/nag-green.log | after e046d2830d | 14 pass / 0 fail |
| logs/NAG-MUT-gate.log | dispatch.ts: the refresher runs on every transport, not only stdio | 12 pass / 2 fail (the http and unset-transport pins) |

## Checkpoint run at e046d2830d

- logs/ckpt-e046d2830d.out, logs/ckpt-e046d2830d-postmerge-summary.tsv, logs/ckpt-e046d2830d-gates-SUMMARY.txt:
  every gate 0, verify 0, tsc 0, dirty 0.
- logs/ckpt-e046d2830d-targeted.log: 38 files on 3 arms, 821 pass / 0 fail.

## B1 (source lines, src + rust; tests and fixtures excluded)

- own, prior: +38/-15
- own, item 7 links options plus the two EMBER-c1-unit4-p8-1 fixes (76ff565473..e046d2830d): +409/-177 (tests: +230/-14)
- carried: imp +177/-45, flagreg +66/-18
- inherited: 7b +6100/-828

## Addendum (logs committed at handoff 4)

All logs named above are now in `logs/`. Also added:
- Item 8 (worker branch vorflux/part8-item8 = 8fefb79af0): `item8-red.log` (0/12), `item8-revert-red.log` (0/13),
  `item8-green.log` (13/0, Rust 11/0/0), `item8-final-rust-arm.log` (192/0), `item8-gates.txt` and `item8-gate-*.log`,
  `item8-regen*.log`, `item8-existing.log`, `item8-lineage-rerun.log`.
- `lineage-base-e046.log`: part5-lineage-closed-direct on base e046d2830d also fails on the [postgres] arm with
  `shadow_seed_fingerprint_context` (17 pass / 1 fail), so that failure is pre-existing, not item 8's.
- G5-40 (vorflux/part8-g540 = 466c1aed65): `G540-red.log` (12/1), `G540-green.log` (13/0).
- `G540-sweep-partial/`: Rust-arm sweep with the G5-40 fix, stopped at handoff. 144 of 343 parity files ran, all rc=0,
  0 "never called" flips. The 145th log is cut off. Files 146-343 were NOT run. G5-40 revert-red was NOT run.
- repair33: `r33-e046.log`, `r33-7b-9f7deeca95.log`, `r33-7b-43b1d4e9d7.log` (11/2 on all three).
- NOT run: the item 8 checkpoint (ckpt-8fefb79af0) was stopped before its targeted run and gates.
