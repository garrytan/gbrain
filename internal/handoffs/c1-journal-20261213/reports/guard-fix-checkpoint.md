TL;DR: GUARD-FIX-1 passed the full standing tests and every active CI verify check. Origin now points to cd4fab5fca4da0f7cf371fc5a311e7023103f3df.

We learned that frozen store rejections require external weak identity tracking. You should keep its justified guard row and map the effect worker before carry sync.

## Result

- One fast-forward commit on a26293562f: cd4fab5fca4da0f7cf371fc5a311e7023103f3df. No force push.
- Full 153 standing files plus new frozen-error regression: 2144 pass, 0 fail, 6 skip, 1 todo; all 154 exit 0. Original 153 now 2143/0.
- `bun run verify` dispatcher: 112 checks (111 pool + 1 solo); pass 111, fail 0, timeout 0, skip 1. Only skip: check:moved-skills, skills/moved-skills.json names no destination.
- Typecheck passed. regen 26/26 fresh. Silent-read, cache-key, module/function and raw-SQL ratchets pass. No guard exemption or EXEMPT_FILES change.
- Affected parity/fail-open suites: 58/0,637 expectations; receipt suite with added lock proof:14/0,158 expectations.

## DYNAMIC-SQL-1 exact SQL proof

Both SQL and parameter capture files are byte-identical (cmp exit 0), SHA256 06c4c4668ee9ad7f10276817d41953854fb3cb289395cca7bbca4b3b831f723e. Captured 46 pairs against accepted pre-fix a26293562f. No SQL golden changed.

| Former site | Fix | Capture coverage |
|---|---|---|
| facts-purge.ts:215 | fixed SELECT/head const | all12 pageSlug×remoteFloor×newest forms |
| facts-purge.ts:219 | fixed on-page/no-page predicate consts | same12 forms, exact params |
| facts-purge.ts:231 | fixed unlinked SELECT/head const | all6 pageSlug×excludePrivate forms |
| facts-purge.ts:234 | fixed on-page/no-page predicate consts | same6 forms |
| persistence-idle-probe.ts:28 | as-const member references canonical max-wait expression | 24 publishing/effectsPaused/foregroundPriority/abandoned forms |
| persistence-owner-scans.ts:56 | fixed import-lock head const | refresh and import forms |
| persistence-state.ts:68 | fixed plain and FOR SHARE statement table | both lock settings, exact params |

Receipt authorization remains on the access-review list. Three-engine tests preserve present/missing/revoked rows and in-transaction revoke visibility. An independent Postgres connection holds FOR UPDATE: plain receipt read succeeds; raw SELECT FOR SHARE and typed locked receipt read both return the same PostgresError 55P03 after lock_timeout. No lock weakening.

## CORE-WORLD-1 proof and justified row

Production error tracking is unchanged. A storeCall can pass through the original frozen invalid_state Error. The existing test requires result===error and unchanged own keys. New tests also preserve every own descriptor, message and prototype for frozen/non-extensible errors, and reject inherited membership. A marker cannot be added to a frozen/non-extensible object; a wrapper changes identity; a prototype marker changes observable behavior and would falsely label inherited objects. External weak membership is required by this contract.

The guard-authorized fallback adds exactly one justified row, no scanner change:
```tsv
src/core/engine-capability-refusal.ts	module_collection	1	GUARD-FIX-1: identity-only weak membership of store rejections; frozen/non-extensible errors must retain identity, own fields/descriptors, prototype and message, so an on-object marker or wrapper cannot preserve the contract. No settings or brain data; weak entries die with each error.
```

Frozen proof 1/0,22 expectations. Isolated attempted on-object marker turns red. Fail-open store-origin suites remain green.

## Red-first and isolated mutants

- Pre-fix dynamic guard fails with seven sites; core guard fails with one collection. Both green after approved fixes.
- Reinstating each of four original SQL files separately makes the dynamic guard fail (all seven sites covered).
- On-object error marker mutant fails frozen-error regression.
- All mutants run only in separate worktree.

## Push receipt
```
REDACT_PREPUSH: false prompted=no deferred=unattended
SEALED: clear
SECRETS: pass (early push)
GUARDS: pass (regen no registered input or output touched (3 entries); guards 1 guard(s) passed: regen-check)
NEXT: Step 18
PUSH: pushed remote=origin ref=vorflux/c1-journal head=cd4fab5fca4da0f7cf371fc5a311e7023103f3df
policy=origin/vorflux/c1-journal@a26293562f0f:.gstack/pregate.json
```

Origin independently verified at cd4fab5fca4da0f7cf371fc5a311e7023103f3df. Persisted scoped early-push verdict pass. The early checkpoint driver emits no SHIP_RECEIPT; no PR-to-master certification is claimed.

## Limits and next order

No adapter file changed, so no digest or shadow adapter-version/evidence-epoch change in GUARD-FIX-1. No product worker gate removed; LINKS-WORKER-1 remains.

EFFECT-WORKER-MAP is read-only and comes before the merge-only carry sync. Carry2cebffe002 still out. No PR. https://github.com/garrytan/gbrain/pull/11589 untouched. Personal brain untouched. No extra cloud VMs created or left running.

https://github.com/garrytan/gbrain/commit/cd4fab5fca4da0f7cf371fc5a311e7023103f3df
