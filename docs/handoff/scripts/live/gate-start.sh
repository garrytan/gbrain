#!/usr/bin/env bash
# Start a trunk gate under EMBER-trunk-disk2:0133-PST and EMBER-trunk-gatedir:0115-PST.
# Usage: gate-start.sh <sha> [extra env assignments via the caller's environment]
# - refuses with < 50 GB free (disk floor)
# - refuses while /var/tmp/trunk/DISK-LOW exists (guard tripped; clear it by hand after review)
# - fresh gate target dir /var/tmp/trunk-target/gate (no stale binaries from other worktrees)
# - gate builds keep the gate script's CI profile; the side-build cap does NOT apply here
set -u
sha=${1:?sha}
if [ -e /var/tmp/trunk/DISK-LOW ]; then echo "REFUSED: DISK-LOW marker present"; exit 3; fi
avail=$(df --output=avail -k / | tail -1 | tr -d ' ')
if [ "$avail" -lt $((50 * 1024 * 1024)) ]; then echo "REFUSED: only $((avail/1024/1024)) GB free (< 50)"; exit 3; fi
pgrep -f 'bash /var/tmp/trunk/disk-guard.sh' >/dev/null || { echo "REFUSED: disk guard not running"; exit 3; }
export PATH=/var/tmp/bun144/bun-home/bin:$HOME/.cargo/bin:$PATH CARGO_TARGET_DIR=/var/tmp/trunk-target/gate CARGO_BUILD_JOBS=3
# EMBER-trunk-4Afb:1104-PST lesson: adapter-hash pre-check before the long steps (run from the worktree at $sha).
if [ -f scripts/build-adapter-digests.ts ]; then
  [ "$(git rev-parse HEAD 2>/dev/null)" = "$(git rev-parse "$sha" 2>/dev/null)" ] || { echo "REFUSED: worktree HEAD is not $sha (adapter pre-check needs it)"; exit 3; }
  flock /var/tmp/trunk/bun.lock bun scripts/build-adapter-digests.ts --check || { echo "REFUSED: adapter digests stale; run bun scripts/build-adapter-digests.ts and commit"; exit 3; }
  echo "adapter-precheck ok"
fi
rm -rf /var/tmp/trunk-target/gate && mkdir -p /var/tmp/trunk-target/gate
echo "gate-start $(date -u +%FT%TZ) sha=$sha free_gb=$((avail/1024/1024)) gate_dir=fresh"
df -h / | tail -1
bash /var/tmp/trunk/trunk-push-gate.sh "$sha"
rc=$?
[ -e /var/tmp/trunk/DISK-LOW ] && echo "NOTE: DISK-LOW marker present: report BLOCKED (disk)"
exit $rc
