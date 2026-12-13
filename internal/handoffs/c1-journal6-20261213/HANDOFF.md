# HANDOFF: EMBER-journal-6 to its successor (Rust journal write lane)

TL;DR: branch `vorflux/c1-journal` is at `3dae261c676f566936e2c68d03f7ca478d1ead46` (pushed fast-forward from
`4f5f4ebf05`, no force). Step 2 of the brief (LINKS-A step 2) is done in three commits: `764d5b4a06`, `81c490c2e4`,
`3dae261c67`. The brief is `/code/.uploaded_artifacts/13897.md` (EMBER-journal-6). Start at step 3 of its order of work
(the PARITY-CODE-1 answer is step 2 in the brief's numbering after LINKS-A; see "Next" below).

We learned that serving the effect-retry reads moves the Rust retry past the capability wall into the owner and
authority checks, which `resumeGatedMirrors` swallows by design. You should pin any Rust resume case at the refusal it
now meets first, and pin the real requeue stop without resume (as `c1-effect-retry.test.ts` does).

## Commits

| Commit | What |
|---|---|
| 764d5b4a06 | BASENAME-SWALLOW-1: link-extraction basename catches call `rethrowEngineRefusal`; `sourceBasenameIndex` builds from `getAllSlugs` when the engine lacks raw SQL. |
| 81c490c2e4 | Test type fix for the basename-index parity backend. |
| 3dae261c67 | 4 remote-link Rust adapters; 4 effect-retry reads moved to `engine-sql/effect-retry.ts` and served on Rust; `lockEffectRow` in `UNMAPPED_WRITE_MEMBERS` (parent DECISION A, 4-08); resumeGatedMirrors Rust re-pin; digests, goldens, coverage, RLS inventory. |

## Gate at 3dae261c67

- Gate (`runners/run-gate.py`, 163 files = 150 + 5 built-in + 5 lane-5 + 3 new): `FILES 163 TOTALS {pass 2204, fail 0,
  skip 6, todo 1} NONZERO []` (`evidence/step2/gate2.out`). The inherited C1 failures did not fail.
- `bun run verify`: 111 pass, 0 fail, 1 skip (moved-skills) (`evidence/step2/verify.txt`). Typecheck alone rc=0 first.
- `check:silent-read-catches` ok, 2213 sites (unchanged). `pregate-allowlist-cache-keys` 65 pass.
- Guards (18 files, `evidence/step2/guards4.txt`): 624 pass, 0 fail.
- coverage.ts --write: 1545/1722. classify-tests --check OK.

## SQL byte identity (`runners/sqlid.ts`, `evidence/step2/sqlid.txt`)

Each moved constant is byte-identical to the literal in `git show 4f5f4ebf05:src/core/persistence/effect-retry.ts`:
LOCK_EFFECT_ROW_SQL (9d9ac23b229ddecb, 56 B, `SELECT * FROM persistence_effects WHERE id=$1 FOR UPDATE`),
RETRY_TRACKED_EFFECTS_SQL (82473eadf9c806ed, 378), SOURCE_REQUESTS_BY_REQUEST_ID_SQL (c5ef2605628f73c3, 85),
SOURCE_REQUEST_BY_ID_SQL (e157e2ca089feece, 69). The requeue lock and UPDATE (effect-retry.ts:279 onward) stay raw.

## Evidence-epoch reset

adapterSourceDigest `dc8068ff…3d876` -> `3d189f9281ac9ad7f3f12e7861d3ed6f352f668a73834201e6ce7f423dd6c020`
(`runners/ad.ts` with `runners/old-digests.ts` = the 4f5f4ebf05 file). The write-map line does not move digests (the
generator reads only `src/core/rust-engine/`; regenerated, byte-identical).

## Hashes

Oracle 2fc6a24c89cd0159, effect-order-model 87c6407cb70da090, c1-effect-pass-capacity 721e1483ecda7a98 (all
unchanged; no worker or order code changed, so M1-M22 were not rerun; step 3 reruns them). New/changed tests:
c1-effect-scans b10ab8f7b4afa6f0, c1-effect-retry 615ebaaba9ad0c2f, c1-remote-links 972d7a77b9f7eb81,
c1-basename-index 2625ce5e52058cfb.

## Named limits

- BASENAME-SUPERSET-1: `rethrowEngineRefusal` also rethrows store-origin errors. Store-origin marks come only from the
  Rust `storeCall`, so PGLite/Postgres behave as at the branch base. Branch base lacks master's later
  `rethrowInterruptedLinkRead`; not ported (out of scope).
- resumeGatedMirrors Rust case: the real requeue `executeRaw` stop is not reached through resume, because the fixture
  request has no credentialed local writer (writer_registration_required) and the worktree effect is held
  (owner_unavailable). The capability-surfacing path is shown with an injected Rust executeRaw refusal from
  `listRetryTrackedEffects`.
- Origin id type word integer (SQL) vs bigint (Rust); bigint JS type number/BigInt/string by arm; underscore and
  non-decimal literals refuse on Rust lockEffectRow.
- Ended `_txScope` -> engine_closed; normal tx end does not set ended. writerReadPolicy runs raw SQL; labelledOnly
  refuses. retryIndexLockParks returns 0 on Rust (baselined capability_refusal_swallowed). Rust retry completes only
  with --dry-run. SWALLOW-SCOPE as ruled.
- rust/docs/store/remote-links.md names tests that do not exist; persistence.md "Effect retry reads" wording.
- e2e goldens (schema-catalog, doctor-json, doctor-hot-checks) not regenerated; run only if they fail.

## Next (brief order)

PARITY-CODE-1 answer; gate move at effects.ts:954 with the Rust pin swap and M1-M22; EFFECT-SWALLOW-2
(trueUpRequests); 3-arm byte parity for links and effect rows, then the 7-page MCP import on a fresh `gbrain init --rust`
brain; census.

## Machine notes

Lane worktree `/code/wt-c1-journal`; addon `/var/tmp/addons/gbrain_engine.4f5f4ebf05.node` (sha256 11542af2…1784, no
Rust change); Postgres 17 on 127.0.0.1:55432 trust auth. Compactions in lane 6: 5 (rotation due).
