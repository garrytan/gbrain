# fullunit/env.sh: shared settings for run.sh, main.sh and runfile.sh. Source it; do not run it.
# Every path comes from an environment variable with a default next to the clone, so the scripts run from a fresh clone.
umask 022
FU_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export FU_DIR
export FU_REPO=${FU_REPO:-$(git -C "$FU_DIR" rev-parse --show-toplevel)}   # a gbrain clone that holds the plan's commits
export FU_PLAN=${FU_PLAN:-$FU_DIR/../cut-plan.json}                         # cut plan (p16 sha1 starts fa62a8ed7d)
export FU_CUT_TS=${FU_CUT_TS:-$FU_DIR/../cut.ts}
export FU_OUT=${FU_OUT:-$(dirname "$FU_REPO")/fu-out}                       # results, cut trees, compare trees
export FU_TARGET=${FU_TARGET:-/var/tmp/trunk-target}                       # cargo target root: one subdirectory per worktree
export FU_SHARDS=${FU_SHARDS:-64}                                           # scripts/test-shard.sh <i> <FU_SHARDS>
np=$(nproc); export FU_P=${FU_P:-$(( np / 4 > 0 ? np / 4 : 1 ))}            # shards at once per cut
export FU_SOLO_CONC=${FU_SOLO_CONC:-3}                                      # bun --max-concurrency for solo reruns
export FU_COMPARE=${FU_COMPARE:-1}                                          # 1: rerun each failing file on the merged head and on master too
mkdir -p "$FU_OUT" "$FU_TARGET"
fu_die(){ echo "fullunit: $*" >&2; return 1; }

# Machine trap 3 (TMPDIR length and the doctor goldens): test/doctor-content-golden and doctor-hot-checks-golden compare
# the brain's used_bytes with a capture made under TMPDIR=/tmp. The stored paths hold TMPDIR, so every character more
# or less moves used_bytes by 6 bytes (measured: 21 characters +102, 10 characters +36). Another 4-character directory
# is not enough: path redaction knows /tmp, so test/doctor-remote-parity.test.ts and test/owner-refusal.test.ts fail
# under /fut on every tree (master: 1/1 and 4/1 under /fut, 2/0 and 5/0 under /tmp). Fix: TMPDIR=/tmp, the default.
# FU_TMP picks another directory; FU_ALLOW_TMP=1 runs anyway when it is not /tmp.
export TMPDIR=${FU_TMP:-/tmp}
[ -d "$TMPDIR" ] && [ -w "$TMPDIR" ] || { fu_die "TMPDIR $TMPDIR is missing or not writable (unset FU_TMP to use /tmp)" || return 1 2>/dev/null || exit 1; }
if [ "$TMPDIR" != /tmp ] && [ "${FU_ALLOW_TMP:-0}" != 1 ]; then fu_die "TMPDIR $TMPDIR is not /tmp; the doctor goldens, doctor-remote-parity and owner-refusal fail on every tree (set FU_ALLOW_TMP=1 to run anyway)" || return 1 2>/dev/null || exit 1; fi

# Machine trap 4 (old git): test/effect-git-secret-gate needs `git maintenance run --detach`, and
# test/sync-partial-clone-2331 needs a newer partial-clone behaviour. Measured: git 2.43.0 fails both on every tree,
# git 2.51.0 passes both (29/0 and 12/0 on the merged head). Fix: put a newer git first, FU_GIT_DIR=<dir holding git>.

# Machine trap 1 (cli-spawn PATH drop): test/helpers/cli-spawn.ts drops every PATH entry that holds a gbrain binary
# from outside the repo. `bun install -g gbrain` puts one in ~/.bun/bin, next to bun itself, so spawned children lose
# that bun and find whatever older bun is left (here /usr/bin/bun 1.3.14: "GBrain requires Bun 1.4.4 or newer").
# Fix: put the real bun alone in $FU_OUT/bin, first on PATH, and drop every PATH entry that holds gbrain or bun.
fu_real_bun=$(readlink -f "$(command -v bun)") || { echo "fullunit: no bun on PATH" >&2; return 1 2>/dev/null || exit 1; }
mkdir -p "$FU_OUT/bin"; ln -sfn "$fu_real_bun" "$FU_OUT/bin/bun"; ln -sfn "$fu_real_bun" "$FU_OUT/bin/bunx"
fu_path=$FU_OUT/bin
[ -d "$HOME/.cargo/bin" ] && fu_path=$fu_path:$HOME/.cargo/bin
IFS=: read -ra fu_parts <<< "$PATH"
for d in "${fu_parts[@]}"; do
  [ -n "$d" ] && [ "$d" != "$FU_OUT/bin" ] && [ ! -e "$d/gbrain" ] && [ ! -e "$d/bun" ] && fu_path=$fu_path:$d
done
# keep the system bun's directory only when it is /usr/bin or /bin (they hold everything else too); trap 2 covers it
for d in /usr/local/bin /usr/bin /bin; do case ":$fu_path:" in *":$d:"*) ;; *) fu_path=$fu_path:$d ;; esac; done
export PATH=$fu_path
[ -n "${FU_GIT_DIR:-}" ] && export PATH=$FU_GIT_DIR:$PATH
fu_g=$(mktemp -d); git init -q "$fu_g"; git -C "$fu_g" maintenance run --auto --quiet --detach > /dev/null 2>&1; fu_grc=$?; rm -rf "$fu_g"
if [ $fu_grc != 0 ] && [ "${FU_ALLOW_OLD_GIT:-0}" != 1 ]; then fu_die "$(git --version) has no 'maintenance run --detach'; set FU_GIT_DIR to a newer git (FU_ALLOW_OLD_GIT=1 runs anyway)" || return 1 2>/dev/null || exit 1; fi
fu_v=$("$FU_OUT/bin/bun" --version)
if [ "$(printf '%s\n1.4.4\n' "$fu_v" | sort -V | head -1)" != 1.4.4 ]; then echo "fullunit: bun $fu_v is older than 1.4.4" >&2; return 1 2>/dev/null || exit 1; fi

# Machine trap 2 (/usr/bin/bun and test/setup-codex-bare-path.test.ts): the test runs Codex entries under the bare
# PATH /usr/bin:/bin and asserts no bun is there. A bun in /usr/bin or /bin (npm's global bun links /usr/bin/bun)
# fails that file on any tree. Fix: remove it (`sudo npm rm -g bun`, or `sudo rm /usr/bin/bun`) before the run.
# FU_ALLOW_SYSTEM_BUN=1 runs anyway; the file then fails for the machine, not the cut.
for b in /usr/bin/bun /bin/bun; do
  if [ -x "$b" ] && [ "${FU_ALLOW_SYSTEM_BUN:-0}" != 1 ]; then
    echo "fullunit: $b exists; it fails test/setup-codex-bare-path.test.ts on every tree. Remove it, or set FU_ALLOW_SYSTEM_BUN=1." >&2
    return 1 2>/dev/null || exit 1
  fi
done

# The environment every test process gets: no database, no addon or arm overrides, no signing.
FU_CLEAN="env -u DATABASE_URL -u GBRAIN_DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_RUST_ENGINE_ADDON -u GBRAIN_TEST_RUST_ARM -u GBRAIN_HOME -u GBRAIN_TEST_RUST_ENGINE_ADDON -u GBRAIN_TEST_RUST_ADDON_REQUIRED -u SHARD GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false"
export FU_CLEAN

# The arm (FU_ARM): which engines the tests run on. The cut, the addon and the compare trees are the same for every arm.
#   pglite   (default) the 64 CI unit shards, DATABASE_URL unset: CI's unit lane.
#   rust     the same 64 shards with GBRAIN_TEST_RUST_ARM=1, so every test/engine-parity/ file adds its Rust arm. The addon
#            is the one built from the tree's own rust/ (rust/target/addon/, where the tests look); a missing addon fails.
#   postgres CI's two PostgreSQL lanes instead of the unit shards: scripts/run-e2e.sh (the E2E lane) and
#            scripts/postgres-unit-arms.ts (persistence-validation's unit-postgres-arms job, the unit files whose
#            PostgreSQL arm runs nowhere else). FU_PG_URLS lists one pgvector test server per worker (space-separated
#            URLs, each database name holding "test"); see the README. run.sh drops and creates each database before
#            each lane and before each file it reruns alone.
export FU_ARM=${FU_ARM:-pglite}
case $FU_ARM in
  pglite) FU_ARMENV= ;;
  rust) FU_ARMENV="GBRAIN_TEST_RUST_ARM=1" ;;
  postgres) FU_ARMENV="GBRAIN_TEST_ALLOW_DATABASE_URL=1"
    read -ra fu_pg <<< "${FU_PG_URLS:-}"
    [ ${#fu_pg[@]} -ge 1 ] || { fu_die "FU_ARM=postgres needs FU_PG_URLS (one pgvector test server URL per worker; README)" || return 1 2>/dev/null || exit 1; }
    for u in "${fu_pg[@]}"; do case ${u##*/} in *test*) ;; *) fu_die "FU_PG_URLS: database ${u##*/} has no 'test' in its name (the e2e guard refuses it)" || return 1 2>/dev/null || exit 1 ;; esac; done ;;
  *) fu_die "FU_ARM=$FU_ARM: use pglite, rust or postgres" || return 1 2>/dev/null || exit 1 ;;
esac
export FU_ARMENV
