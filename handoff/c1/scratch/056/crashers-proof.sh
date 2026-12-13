#!/usr/bin/env bash
set -u -o pipefail
repo=/code/c1-056-crashers
cd "$repo"
paths=(
 src/commands/doctor/checks/auto-chronicle.ts
 src/commands/doctor/checks/legacy-job-authority.ts
 src/commands/doctor/checks/legacy-token-grants.ts
 src/commands/doctor/checks/memory-proposals.ts
 src/commands/doctor/checks/unscoped-multi-user-token.ts
 src/commands/doctor/checks/wakeshift.ts
 src/commands/doctor/checks/write-gate-hold-ambiguous.ts
)
backup=/var/tmp/c1/056/crashers-proof-backup
rm -rf "$backup"; mkdir -p "$backup/src/commands/doctor/checks" "$backup/src/commands/doctor"
for path in "${paths[@]}"; do cp "$path" "$backup/$path"; done
cp src/commands/doctor/capability-evidence.ts "$backup/src/commands/doctor/capability-evidence.ts"
restore() {
  for path in "${paths[@]}"; do cp "$backup/$path" "$path"; done
  cp "$backup/src/commands/doctor/capability-evidence.ts" src/commands/doctor/capability-evidence.ts
}
trap restore EXIT
# BASELINE RED: production restored to approved detached head; test stays expanded.
git restore --source=HEAD --worktree "${paths[@]}"
rm -f src/commands/doctor/capability-evidence.ts
set +e
bun test test/c1-doctor-crasher-evidence.test.ts > /var/tmp/c1/056/crashers-baseline-red.log 2>&1
rc=$?
set -e
printf 'baseline_rc=%s\n' "$rc" >> /var/tmp/c1/056/crashers-baseline-red.log
if [ "$rc" -eq 0 ]; then echo 'baseline unexpectedly green' >&2; exit 1; fi
# Restore fixed implementation and require green.
restore
bun test test/c1-doctor-crasher-evidence.test.ts > /var/tmp/c1/056/crashers-expanded-green.log 2>&1
# Plain-revert RED: replace only the seven production files, preserving test and helper.
git restore --source=HEAD --worktree "${paths[@]}"
set +e
bun test test/c1-doctor-crasher-evidence.test.ts > /var/tmp/c1/056/crashers-plain-revert-red.log 2>&1
rc=$?
set -e
printf 'plain_revert_rc=%s\n' "$rc" >> /var/tmp/c1/056/crashers-plain-revert-red.log
if [ "$rc" -eq 0 ]; then echo 'plain revert unexpectedly green' >&2; exit 1; fi
restore
bun test test/c1-doctor-crasher-evidence.test.ts > /var/tmp/c1/056/crashers-restored-green.log 2>&1
