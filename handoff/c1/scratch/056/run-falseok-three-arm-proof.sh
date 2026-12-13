#!/usr/bin/env bash
# Runs every titled assertion separately so one expected red cannot hide another.
set -uo pipefail
repo=/code/c1-056-falseok
base=14e042b9becc2805645b8d56735c2d6373374c23
out=/var/tmp/c1/056/falseok-three-arm-proof.log
files=(
  src/commands/doctor/skill-checks.ts
  src/commands/doctor/checks/data-integrity.ts
  src/commands/doctor/checks/queue-assets.ts
  src/commands/doctor/checks/local-edit-adoptions.ts
)
titles=(
  skill-preconditions-refusal-never-means-empty-corpus
  skill-precondition-ordinary-accessor-defaults-unchanged
  modality-refusal-is-unknown-not-old-schema
  unified-enabled-refusal-is-unknown-not-pre-migration
  image-census-refusal-emits-image-warning-and-retains-ocr
  ocr-counter-refusal-is-not-ocr-not-in-use
  local-edit-adoption-capability-refusal-is-warning-not-ok
  local-edit-adoption-ordinary-error-stays-informational
)
backup=$(mktemp -d /var/tmp/c1/056/falseok-proof.XXXXXX)
for file in "${files[@]}"; do
  mkdir -p "$backup/$(dirname "$file")"
  cp "$repo/$file" "$backup/$file"
done
restore_current() {
  for file in "${files[@]}"; do cp "$backup/$file" "$repo/$file"; done
}
restore_current_trap() { restore_current; rm -rf "$backup"; }
trap restore_current_trap EXIT
install_base() {
  for file in "${files[@]}"; do git -C "$repo" show "$base:$file" > "$repo/$file"; done
}
run_title() {
  local arm=$1 title=$2 logfile=$3 rc
  shift 3
  (cd "$repo" && env "$@" bun test --test-name-pattern "$title" test/c1-doctor-falseok-evidence.test.ts) >>"$logfile" 2>&1
  rc=$?
  printf 'stage=%s arm=%s title=%s exit=%s\n' "$stage" "$arm" "$title" "$rc" >>"$out"
  return "$rc"
}
run_arm() {
  local arm=$1 port=$2
  local logfile=/var/tmp/c1/056/falseok-${stage}-${arm}.log
  local -a arm_env=("HOME=/var/tmp/c1/056/falseok-home-${stage}-${arm}" "GBRAIN_TEST_SCHEMA=c1_056_falseok_${stage}_${arm}" "GBRAIN_TEST_LOG_PREFIX=c1-056-falseok-${stage}-${arm}" "BUN_CONFIG_MAX_HTTP_REQUESTS=1")
  if [[ $arm != pglite ]]; then
    arm_env+=("GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/c1-merge-dfa5.node" "GBRAIN_TEST_BACKEND=rust" "GBRAIN_TEST_ALLOW_DATABASE_URL=1" "DATABASE_URL=postgresql://postgres@127.0.0.1:${port}/gbrain_c1_test" "PGOPTIONS=-c search_path=c1_056_falseok_${stage}_${arm}")
  else
    arm_env+=("GBRAIN_TEST_BACKEND=pglite")
  fi
  mkdir -p "/var/tmp/c1/056/falseok-home-${stage}-${arm}"
  : >"$logfile"
  local title rc failures=0 passes=0
  for title in "${titles[@]}"; do
    if run_title "$arm" "$title" "$logfile" "${arm_env[@]}"; then passes=$((passes + 1)); else failures=$((failures + 1)); fi
  done
  printf 'stage=%s arm=%s pass=%s fail=%s\n' "$stage" "$arm" "$passes" "$failures" >>"$out"
  if [[ $expect == green && ($passes != 8 || $failures != 0) ]]; then return 1; fi
  if [[ $expect == red && ($passes != 2 || $failures != 6) ]]; then return 1; fi
}
run_all_arms() {
  local failed=0
  run_arm pglite 0 || failed=1
  run_arm rust-pg17 55432 || failed=1
  run_arm rust-pg16 55433 || failed=1
  return "$failed"
}
: >"$out"
printf 'addon=%s\n' "$(test -f /var/tmp/addons/c1-merge-dfa5.node && echo present || echo missing)" >>"$out"
printf 'pg17=%s pg16=%s\n' "$(pg_isready -h 127.0.0.1 -p 55432 -d gbrain_c1_test >/dev/null && echo ready || echo unavailable)" "$(pg_isready -h 127.0.0.1 -p 55433 -d gbrain_c1_test >/dev/null && echo ready || echo unavailable)" >>"$out"
# Chronology: product edits predated this expanded test. This is a post-hoc
# baseline discrimination run with the helper present, not a test-first claim.
stage=baseline-owned-production expect=red
install_base
run_all_arms || exit 1
stage=fixed-green expect=green
restore_current
run_all_arms || exit 1
stage=plain-revert-red expect=red
install_base
run_all_arms || exit 1
stage=restored-green expect=green
restore_current
run_all_arms || exit 1
printf 'all-required-stages-complete\n' >>"$out"
