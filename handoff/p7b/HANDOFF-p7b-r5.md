# Part 7b handoff r5 (2026-12-12 ~17:00Z)

TL;DR: PR 11510 (https://github.com/garrytan/gbrain/pull/11510) is OPEN and HELD for the fix round (EMBER-7b-neondelta-1 addenda 1-4, EMBER-7b-port-11466-conv, EMBER-7b-ci-red-2). All fixes are pushed. origin/vorflux/part7b = 7bf6cdd3a9 (plain merge of master 82ce78ae2b, PR 11468, on top of 414675e77d). Remaining: green cheap tier at 7bf6cdd3a9, /ship at that head, PR body update, one READY. No full-ci ask and no queue line until the neon + carbon re-review of the fix commits clears.

## Heads
| Ref | SHA | State |
|---|---|---|
| origin/vorflux/part7b | 7bf6cdd3a9 | pushed 16:46Z; CI running |
| previous head | 414675e77d | CI all green (Test 48992515523, Rust engine 48992515391) |
| master merged | 82ce78ae2b | clean merge; only overlap test/postgres-unit-arms.txt (auto-merged, both sides kept); no new src raw SQL |

## Fix SHAs (counts RED / GREEN / revert-RED; full notes /var/tmp/p7b/scratch/fix-round-notes.md)
- MF1 0c11483605 (30/17, 51/0, 30/17); 355ae6c160 (43/2, 69/0, 43/2). Named limits in PR body.
- MF2 f63be9fd0a, MF3 d832cc1db1, MF4+A 1dc7f7ee87, SF7+C 010d8895df, MF5 1800b94143, B 4e7b285bec, D 1d082b42a9 (message overclaims a persistence drop), c7746bb9f2.
- MF6 f9f7ec14c3 (0/1, 1/0, 0/1). MF7 cf658366cf (0/12, 12/0, 0/12).
- MF8 754bd8222e, b931409acb, b6e354c5a7, 38711285da. SF8 637afd259c (5/1, 6/0, 5/1).
- SF6 generator 251ad23e5f: `node rust/scripts/render-store-boundaries-doc.mjs [--check]`; blank cells 59 -> 0.
- CI1-3 census: 7f3f881a7c .. 6653255b8e. CI4 9888e09747 (RED 0/1, GREEN 5/0 + drift 1/0, revert-RED 4/1). CI5 414675e77d (15/1, 16/0, 15/1).
- CI-red at 193fb62601: 23a18f531b (Semgrep replaceAll), 0fe895e518 (rust source classes), 7f255178c3 (part5 claim-conflict, 14/1 -> 15/0).
- port-11466-conv 0c5ed3a2c8 + d093637280 (part7b-71a RED 15/7, GREEN 21/0, revert-RED TS 19/2, Rust 15/7).
- b1c64991ae (deleted EXEMPT entries) was reverted by 0bdafbb4fc before any push.

## Gates at 7bf6cdd3a9
typecheck 0; regen-all --check fresh 26; render --check 0; store boundaries 0; raw-sql ratchet ok (5394); silent-read ok (2353); postgres-lane-coverage 1735/1736 (1 allowlisted); engine-sql ratchet, module-size, function-size 0; coverage 0; master-preserved PASS 0/19; census shard1 1323/0, shard2 1481/0; master's new/touched tests all green (gbev267 21/0, keyword-paging 37/0, parity 18/0, decide-read-request-abort 51/0, ...).
Rust gates at 1f6a7a3dfb (no Rust change since): cargo test 3647/0, parity-all 304 files 0 failed.
Stress at 414675e77d: 118/119 files x10 pass; part5-refusal-other fails only on the harness env (RUN_PART5_LEGACY_PRODUCT_TESTS not passed); a direct 10/10 loop covers it.

## Next
1. Confirm the cheap tier (Test) is green at 7bf6cdd3a9; record URLs.
2. /ship run ship-20261212T164807-5d5997 (record /var/tmp/p7b/ship2/rec.md, env gsenv.sh). Old run ship1 abandoned. Full suite deferred to CI.
3. PR body (/var/tmp/p7b/scratch/pr-body.md) via `gh api -X PATCH repos/garrytan/gbrain/pulls/11510 -F body=@<file>`; then one READY.
4. Cleanup: stale addons, DBs p7b_w1-3 + p7b_stress_test, branch vorflux/p7b-fix-conv, /var/tmp/p7b/ship-target, /var/tmp/p7b/sg.

## Rules
Never merge to master, never auto-merge, never force-push; no rebase/amend/reset/stash/add -A. Byte-identical output on 3 engines. Never edit check scripts; regenerate baselines with their generators. Keep internal names out of public text except the approvals line.
