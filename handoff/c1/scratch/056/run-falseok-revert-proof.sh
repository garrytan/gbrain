#!/usr/bin/env bash
set -euo pipefail
repo=/code/c1-056-falseok
out=/var/tmp/c1/056/falseok-revert-red.log
files=(
  src/commands/doctor/skill-checks.ts
  src/commands/doctor/checks/data-integrity.ts
  src/commands/doctor/checks/queue-assets.ts
  src/commands/doctor/checks/local-edit-adoptions.ts
)
backup=$(mktemp -d /var/tmp/c1/056/falseok-backup.XXXXXX)
restore() {
  for file in "${files[@]}"; do
    mkdir -p "$repo/$(dirname "$file")"
    cp "$backup/$file" "$repo/$file"
  done
  rm -rf "$backup"
}
trap restore EXIT
for file in "${files[@]}"; do
  mkdir -p "$backup/$(dirname "$file")"
  cp "$repo/$file" "$backup/$file"
  git -C "$repo" show 14e042b9becc2805645b8d56735c2d6373374c23:"$file" > "$repo/$file"
done
set +e
(cd "$repo" && bun test test/c1-doctor-falseok-evidence.test.ts) >"$out" 2>&1
rc=$?
set -e
printf 'revert_test_exit=%s\n' "$rc" >>"$out"
if [ "$rc" -eq 0 ]; then
  echo 'expected reverted production test to fail' >>"$out"
  exit 1
fi
