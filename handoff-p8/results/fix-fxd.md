Branch vorflux/part8-fxd, head 04a27c56ab (base 2ec10be9e7). No push, no PR.

| ID | red SHA | green SHA | red log | green log | revert-red log | notes |
|---|---|---|---|---|---|---|
| INIT-ROUTING | 5335c401d8 | a5b3977bf0 | /var/tmp/p8/logs/astra/INIT-ROUTING-red.log | /var/tmp/p8/logs/astra/INIT-ROUTING-green.log | /var/tmp/p8/logs/astra/INIT-ROUTING-revert-red.log | keyless notice and no-provider hint moved to init-keyless-notice.ts; Rust text names no init command |
| INIT-CONFIG | 5335c401d8 | a5a07a6118 | /var/tmp/p8/logs/astra/INIT-CONFIG-red.log | /var/tmp/p8/logs/astra/INIT-CONFIG-green.log | /var/tmp/p8/logs/astra/INIT-CONFIG-revert-red.log | convertedLocalConfig shared by both engines |
| INIT-ERRORS | 5335c401d8, cd4a23b25a | 0229623d0b | /var/tmp/p8/logs/astra/INIT-ERRORS-red.log, /var/tmp/p8/logs/astra/INIT-ERRORS-disconnect-red.log | /var/tmp/p8/logs/astra/INIT-ERRORS-green.log | /var/tmp/p8/logs/astra/INIT-ERRORS-revert-red.log | preflight failure matches PGLite; disconnect best-effort; engineFactory test seam |
| INIT-OPTIONS | 5335c401d8 | 04789a7462 | /var/tmp/p8/logs/astra/INIT-OPTIONS-red.log | /var/tmp/p8/logs/astra/INIT-OPTIONS-green.log | /var/tmp/p8/logs/astra/INIT-OPTIONS-revert-red.log | --search-mode, --surface, JSON success, first-run notices, quickstart |
| INIT-EMBED-UPGRADE | b3a25aace3 | 04a27c56ab | /var/tmp/p8/logs/astra/INIT-EMBED-UPGRADE-red.log | /var/tmp/p8/logs/astra/INIT-EMBED-UPGRADE-green.log | /var/tmp/p8/logs/astra/INIT-EMBED-UPGRADE-revert-red.log | structured refusal; doctor/readiness no-command fix for Rust |
| INIT-NO-EMBED-HINT | b3a25aace3 | 04a27c56ab | /var/tmp/p8/logs/astra/INIT-NO-EMBED-HINT-red.log | /var/tmp/p8/logs/astra/INIT-NO-EMBED-HINT-green.log | /var/tmp/p8/logs/astra/INIT-NO-EMBED-HINT-revert-red.log | same commit as EMBED-UPGRADE |
| lint follow-up | n/a | a63e94d8e9 | n/a | n/a | n/a | readiness-advice-lint allowlist entry moved with the hint; init.ts module-size ceiling 1885 -> 1833 |

## Wind-down (EMBER-p8-handoff-1)
- Pushed head: 04a27c56ab27890a98fd0f7a3cc74dd65a65aadf (origin/vorflux/part8-fxd, no force-push). check-master-preserved --no-fetch: PASS (0/8).
- Done: findings 1-6, all red/green/revert-red, SHAs and log paths in the table above.
- Stopped on: none (nothing in progress). Findings not started: none.
- Uncommitted non-green work: none (working tree clean).
- cli-flag-registry regen: not needed (no flags added or changed).
- Known gap: embedding_plane_disagreement doctor check (doctor/checks/embedding-plane.ts) still calls enableArgv directly and would suggest a PGLite-style command for a Rust brain.
- Cleanup: gbrain_fxd dropped; /var/tmp/p8/target-fxd emptied (cargo clean).
