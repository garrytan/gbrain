# Round 21 evidence matrix (EMBER-mu-r21-1 + EMBER-mu-r21-neon7-1 + EMBER-mu-r21-carbon7-1 + EMBER-mu-r20-stoppin-2)

Base 294d9b2c3c. Branch vorflux/mu-r21, head 3a7e88edec (pushed fast-forward to vorflux/mu-unitB). Counts are pass/fail.
Red = the test commit's tests on the code before the fix (the fix's parent). Green = at the fix. Revert = the fix
commit's non-test diff (src, scripts) reversed at the fix, tests kept. Arms: pglite, pg (Postgres 17), embedded
(in-process Rust addon), served (served client, env route, GBRAIN_TEST_RUST_MU_ARM=env), config (served client, config
route). Rust arms use the base addon for red and revert of TS items (only K6 changes Rust) and the head addon (built
at the integrated head, K6 Rust included) for green.

| Item | test -> fix | file | red | green | revert | arms |
|---|---|---|---|---|---|---|
| K1 MUST core block: a key acting for another member keeps its own floor | 1145939187 -> f994c8b5be | test/as-preview-pack-core-sources.test.ts | pglite 19/2, pg 19/2 | 21/0, 21/0 | 19/2, 19/2 | pglite, pg (op layer above the engine; file covers the --as preview and the remote member key). Corrected pin: line 162 `bob-key` + obo member:carol kept -> dropped. New case: OWNER owns default, bob-key obo member:owner-example -> dropped. The actor branch has no gap (attest needs a credential bound to no member, members.ts:426). |
| N6 owner lookup inside the caller-free, local wrapper | e25a503bb8 -> e7cbcfa0df | test/as-preview-pack-core-sources.test.ts | pglite 21/1, pg 21/1 | 22/0, 22/0 | 21/1, 21/1 | pglite, pg (spy on getConfig(access.owner_member): identity 1 / remote true before, 0 / false after) |
| K2 = N5 MUST store and brain calls through the enclosing handle inside a nested callback | 40306e2095 -> f0487ef914 | test/engine-parity/transaction-settings-order.test.ts (2 new cases: one level kept and rolled back by a throw; two levels with an early store and the inner savepoint thrown away) | pglite 9/0, pg 9/0, embedded 9/0 (reference arms), served 7/2, config 7/2 (10 s hang race) | 9/0 x5 (managed 9/0) | pglite/pg/embedded 9/0, served 7/2, config 7/2 | 5 arms. Embedded has no gap (store-returning members call the scope's brain inside the innermost savepoint). lockPageKeys keeps its refusal. |
| K2 AST pin | (same) | test/remote-admit-dispatchers.test.ts | 35/0 | 35/0 | 34/1 | pin edited in the fix commit: 2 lines (`brain.${prop}` and `${member}.${prop}` now send `{ txn: String(innermostNestedChild(ref) ?? ref) }`), each with a reason comment |
| N4 rollback answered write_conflict is a rollback failure | 7e7aad2c7a -> 4f5d2c07a2 | test/rust-served-txn-retry.test.ts | 11/2 | 13/0 | 11/2 | served client (top level and nested). Rust server never answers a rollback write_conflict (session-calls.ts); write_conflict stays a retryable lost commit for the run itself, not for the rollback. Keep-green at 607472f6fb, served env and config: chronicle-decision 8/0, managed-on-rust 12/0, multi-writer-conformance 26/0, oauth-clients 21/0, repair-history-kinds 15/0. |
| K4 innermostNestedChild walks only its own chain | 192469f94c -> 607472f6fb | test/rust-nested-callback.test.ts (new, 3 unit cases) | 1/2 | 3/0 | 1/2 | unit |
| K4 two-engine served case | (same) | test/rust-served-txn-retry.test.ts | 13/1 (engine_capability_missing "putPage cannot run from a second process") | 14/0 | 13/1 | served client |
| Ratchet N1 malformed `# scope-change:` is a violation | c32a9e6e4a -> 2551efee2c | test/check-remote-flag-reads.test.ts | 46/9 | 47/8 | 46/9 | scratch git repos (the later items' red tests are still red here) |
| Ratchet N2 removing `# ceiling-ops:` fails | c32a9e6e4a -> dd5669b542 | same | 47/8 | 48/7 | 47/8 | |
| Ratchet K3 prior baseline script, marker floor, SCANNER_VERSION never decreases | c32a9e6e4a -> d9dbdd3cb0 | same | 48/7 | 52/3 | 48/7 | |
| Ratchet K5a stale code allowance, --prune raises comments | c32a9e6e4a, prep 7c60391723 -> 8bf9f8b7e1 | same | 52/3 | 53/2 | 51/4 | prep is fixtures only (green on the old script). Pin change: the prune test expects the gate row `\t1` comments column; CLEAN_ROWS and the merge-commit row gained `\t1`. Revert is one lower than red because that pin needs the fix. |
| Ratchet K5b typed parameter scoped to the function | c32a9e6e4a -> f1288b5893 | same | 53/2 | 54/1 | 53/2 | also widens a handler's first parameter (same gap) |
| Ratchet N3 isRemoteCaller.call/.apply/.bind | c32a9e6e4a -> 1515f47431 | same | 54/1 | 55/0 | 54/1 | header ac507ce0a8; structural-suites.tsv regenerated 6088b56b9a. No count rise, so no scope-change commit. |
| K6 timeline dates: microsecond rounding and 24:00:00 bound, 128-byte cast buffer, NUL in date, one-digit month/day | 5253804684 -> 3fc3b9787d | test/engine-parity/timeline.test.ts; rust timeline.rs unit tests | parity: pglite 42/0, pg 42/0, embedded 38/4, served 38/4, config 38/4 (base addon); cargo 55/4 | parity 42/0 x5 (head addon), managed 42/0; cargo 59/0 | parity embedded/served/config 38/4 (base addon = fix reversed); cargo 55/4 (fix's rust diff reversed at 3fc3b9787d) | 5 arms + cargo. Still refused and pinned: 3-digit day, 3/5-digit years, named zones. |
| Stop pin (EMBER-mu-r20-stoppin-2) | 6321297014 | test/rust-arm-harness.test.ts (lane-2.tsv collate-persistence-b row) | 46/1 | 47/0 | n/a (data row) | due 2026-12-10 -> 2026-12-19, reason starts "extended once on 2026-12-12 from 2026-12-10: lane LM ..." |
| Parity lists | 67d2a54eb6 | coverage.tsv, rust-tally.tsv, rust-managed-tally.tsv | | | | transaction-settings-order 5 -> 9 (the old row was stale: 7 cases at base); timeline 37 -> 42 (stale by one at base) |
| Typecheck fix | 3a7e88edec | transaction-settings-order test tuple type | | typecheck rc=0 | | the K2 red commit 40306e2095 had 5 TS errors (test type only) |

Ratchet numbers re-run with item.sh at the integrated SHAs (same as the subagent's on its own branch).
