# HANDOFF: multi-user Rust lane, round 13 (TAG EMBER-mu-r13)

Never merge this branch. Living file: updated after each step.

## Branches
| Branch | SHA | Rule |
|---|---|---|
| `rust-engine/multiuser` | 39bb3153b0 | Do not push. |
| `vorflux/multiuser-trunk7-backup` | 5cafa46b5b | Never move. |
| `vorflux/mu-slug-exact` | see log below | ff only. |
| `vorflux/mu-unitB` | 9461f3a3c7 | Unit B paused. |

## Env
Worktree /var/tmp/wt-mu17, CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu17, CARGO_PROFILE_DEV_DEBUG=line-tables-only.
`arms.sh <tag> <file> [pglite pg embedded served config]` (5 arms; pg = GBRAIN_TEST_BACKEND=postgres). Logs /var/tmp/mu17/.
Postgres: `sudo -n pg_ctlcluster 17 main start; sudo -n -u postgres psql -c "ALTER ROLE ubuntu PASSWORD 'local-test-cluster'"`.

## Step log
1. sealChunks (ruling 1): KEPT with a test. 775b153c73 adds parity case "sealChunks by a capital spelling ...".
   Red (sealChunks exact read reverted): embedded/served/config 20/1 each, PageRevisionConflictError (twin's revision).
   Green: pglite 21/0, pg 21/0, embedded/served/config 21/0. Addon md5 (41efed9b23 code, this machine) a875b62451589fa8354dd7250d652381.
2. N5 + CARBON-6: in progress.
