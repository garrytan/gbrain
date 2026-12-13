# Part 8 evidence 18: scoped addon reserved-key fix (EMBER-p8-ckpt-11322402-ruling-1, item a)

Branch `vorflux/part8-addon-key` = `49bac022bc7ab90dc0a9efdeb0021e2e597d0457` (tree `6aa93df438`), pushed, ls-remote checked.

| commit | kind | content |
|---|---|---|
| `661b367b79` | test | 72 cases `test/engine-parity/part8-addon-key.test.ts` (unchanged) |
| `cc7e87a685` | fix (base match) | `git cherry-pick -x 96d5a87a98` (jsonb_param, persistence.rs:401) |
| `49bac022bc` | fix | the scoped fields below, all through `crate::jsonb::plain`, no copied decoder |

Fields (file:line at `49bac022bc`, `rust/crates/gbrain-store/src/`):

| struct / decoder | field | line | helper |
|---|---|---|---|
| WriteRequestInsert | intent | persistence.rs:817 | plain::de_value |
| WriteRequestInsert | authority | persistence.rs:819 | plain::de_value |
| WriteCompletion (also in WriteCancellation by flatten) | outcome | persistence.rs:1082 | plain::de_value |
| WriteCompletion | error_detail | persistence.rs:1091 | plain::de_value |
| WithdrawalEffectsSpec | data | persistence/effects.rs:411 | plain::de_value |
| JobInsert | data | jobs.rs:585 | plain::de_value |
| JobInsert | quiet_hours | jobs.rs:606 | plain::de_opt_value |
| JobInsert | submission_authority | jobs.rs:610 | plain::de_opt_value |
| text decoder | stampEffectClaim owner_json | persistence/effect_worker.rs:338 | plain::from_slice |
| text decoder | admitJob spend_authorization | jobs.rs:1147 | plain::from_slice |
| EffectRecord (stored row read) | data | persistence/effects.rs:45 | plain::de_value (was jsonb::de_value) |
| EffectRecord (stored row read) | claim_owner | persistence/effects.rs:62 | plain::de_opt_value (was jsonb::de_opt_value) |

The two EffectRecord lines are beyond the named 8 + 2. Attempt 1 (without them, `logs/addon-key-fix/attempt1/`) gave 67 / 5: the writes now landed, but the stored effect row could not be read after the reopen ("unreadable effect row: trailing comma at line 1 column 532", code store_corrupt) for 3 stampEffectClaim owner cases and 2 data.skipped cases. A write that leaves an unreadable row is worse than the refusal, so the stored read of the same two columns moved to plain. EffectRecord outcome and recovery (written by settle, not by these members) stay on the generic visitor: sweep item.

Parity (72 cases: each field x 4 shapes: reserved key first; reserved key first with a value that is not JSON; reserved key first only after jsonb reorder; reserved key nested in an array. Each case writes, reopens the store, then reads):

| run | addon (sha256) | DB | PGLite | Postgres | Rust | log |
|---|---|---|---|---|---|---|
| red at `cc7e87a685` | `p8-ak-red.node` c7428e8a... | gbrain_test_p8k_a | 72 / 0 | 72 / 0 | 33 / 39 red | `logs/addon-key-fix/red/parity-red.log` |
| fix `49bac022bc` (gated uncommitted, committed unchanged) | `p8-ak.node` 697cbbee... | gbrain_test_p8k_d | 72 / 0 | 72 / 0 | 72 / 0 | `logs/addon-key-fix/parity-green.log` |
| revert (fix patch reversed, then restored byte-identical) | `p8-ak-rev.node` c7428e8a... (same bytes as red) | gbrain_test_p8k_b | 72 / 0 | 72 / 0 | 33 / 39 red | `logs/addon-key-fix/parity-revert.log` |

All 39 red failures are `[rust]` errors, 0 on PGLite or Postgres. Red texts: "invalid length 2, expected fewer elements in map", "expected 1 element in map" (cancelWriteRow), "expected ident at line 1 column 2". 33 green at red = the 15 the jsonb_param pick fixed plus 18 that were green before.

Related parity at fix (14 files: claim-lifecycle, effect-claim-stamp, effect-settle, journal-group, journal-receipt-reads, lane-claim, page-purge-journal, remirror-effects, sync-admission, sync-routing-job-admission, worktree-admission, persistence, retained-sources, checkpoint-validation): 74 / 0 (`parity-related.log`).

Gates at fix:
- fmt 0.
- clippy `-p gbrain-store -p gbrain-napi --all-targets --all-features --locked -D warnings`: rc 101, only `jobs.rs:1981` collapsible_if. Blame 65a20c5ea4 (before this branch); fixed on batch3 by 1d6f26df16. Diagnostic run with `-A clippy::collapsible_if` on the command line (no code change): 0 (`clippy-diag.log`).
- store boundaries `check-store-boundaries.mjs`: 0 (558 files, 8920 imports). `--edges` is identical at base and fix (680 pairs, 8920 sites).
- `test/rust-engine-store-boundaries.test.ts`: 280 / 1. The 1 is "review 14: derives design totals": the design doc says 8,912 sites, the base already has 8,920. Base red (edges identical), not touched.
- module size 0, function size 0, regen 0, tsc 0.
- store all tests `--no-fail-fast`: 3616 / 1, the base red key_registry FACT 0x12 (fixed on batch3 by ed9c27411a) (`native-store-all-nff.log`). The first run without `--no-fail-fast` stopped after that binary (`native-store-all.log`, 2708 / 1).

Driver `logs/addon-key-fix/akfix-gates.sh` (attempt 1 ran its earlier form with the red build), fix diff `ak-fix.patch`. All builds via the lock-and-touch wrapper; each build log shows "Compiling gbrain-store (/var/tmp/p8/wt-ak/...)".

Not touched: guard-fix `c4d207b546`, paths2 `96d5a87a98`, r2fix `8c889ddcd7`, batch3 `ed9c27411a`, the held final-check fixes. The 178-field census stays a sweep item. No join branch. Nothing merged.
