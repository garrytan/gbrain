#!/usr/bin/env bash
# Run only after the integrator supplies the final committed SHA.
# This script never edits the repository and never contacts a provider.
# It runs independent gates even after failures, records every result, and exits nonzero at the end if any gate failed.
set -uo pipefail

repo="${GBRAIN_GATE_REPO:-/code/garrytan/gbrain-part7-withdrawals}"
expected_sha="${1:?usage: $0 <final-commit-sha>}"
expected_sha="$(git -C "$repo" rev-parse --verify "${expected_sha}^{commit}")" || exit 2
head_sha="$(git -C "$repo" rev-parse HEAD)" || exit 2
if [ "$head_sha" != "$expected_sha" ]; then
  printf 'ERROR: HEAD=%s, expected final SHA=%s\n' "$head_sha" "$expected_sha" >&2
  exit 2
fi
if [ -n "$(git -C "$repo" status --porcelain)" ]; then
  printf 'ERROR: worktree is not clean; do not gate a mixed tree.\n' >&2
  exit 2
fi

export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR='/var/tmp/cargo-part7-withdrawals'
export TMPDIR='/var/tmp'
export GBRAIN_TEST_DB=1
export GBRAIN_CI_DISABLE_TEST_ENV_FILE=1
export GBRAIN_MODEL_DISCOVERY=off
export BUN_NO_ENV_FILE=1
export DATABASE_URL="${GBRAIN_GATE_DATABASE_URL:?set an isolated disposable PostgreSQL test URL}"
export GBRAIN_PGBOUNCER_E2E_URL="${GBRAIN_GATE_PGBOUNCER_E2E_URL:?set an isolated transaction-mode PgBouncer URL with prepare=false}"
export GBRAIN_CI_REQUIRE_PGBOUNCER=1

# Prevent E2E's deliberate provider-key opt-in from receiving machine credentials.
for name in $(env | sed 's/=.*//' | grep -E '^(ANTHROPIC|OPENAI|GOOGLE|GEMINI|GROK|XAI|MISTRAL|COHERE|VOYAGE|PERPLEXITY|AZURE_OPENAI|AWS_)_' || true); do unset "$name"; done

logs="/var/tmp/gbrain-part7-withdrawals-gates/${expected_sha}"
mkdir -p "$logs"
summary="$logs/summary.tsv"
printf 'command\tstatus\tseconds\tlog\tnote\n' > "$summary"
any_failed=0
home_root=$(mktemp -d '/var/tmp/gbrain-part7-withdrawals-home.XXXXXX')
export HOME="$home_root"
export GBRAIN_HOME="$home_root"
mkdir -p "$HOME/.gbrain"
addon_backup=''
addon_path=''

restore_addon() {
  if [ -n "$addon_backup" ] && [ -f "$addon_backup" ] && [ -n "$addon_path" ]; then
    mv -f "$addon_backup" "$addon_path"
  fi
}
cleanup() {
  restore_addon
  rm -rf "$home_root"
}
trap cleanup EXIT INT TERM

run_gate() {
  local label="$1" timeout_seconds="$2"; shift 2
  local started ended rc=0
  started=$(date +%s)
  printf '\n===== %s (timeout %ss) =====\n' "$label" "$timeout_seconds" | tee "$logs/${label}.log"
  # timeout exit 124 and signal exits are retained in the TSV; return success here so every later independent gate runs.
  # Shell functions need a bash child because timeout can execute only external commands.
  if [ "$(type -t "$1" 2>/dev/null || true)" = function ]; then
    local function_name="$1"
    (cd "$repo" && timeout --signal=TERM --kill-after=60 "$timeout_seconds" bash -c "$(declare -f "$function_name"); $function_name") >>"$logs/${label}.log" 2>&1 || rc=$?
  else
    (cd "$repo" && timeout --signal=TERM --kill-after=60 "$timeout_seconds" "$@") >>"$logs/${label}.log" 2>&1 || rc=$?
  fi
  ended=$(date +%s)
  printf '%s\t%s\t%s\t%s\t%s\n' "$label" "$rc" "$((ended - started))" "$logs/${label}.log" 'executed' >> "$summary"
  if [ "$rc" -ne 0 ]; then
    any_failed=1
    printf 'FAIL: %s (exit %s); continuing. See %s\n' "$label" "$rc" "$logs/${label}.log" >&2
  fi
  return 0
}

record_skip() {
  local label="$1" note="$2"
  printf '%s\tSKIPPED\t0\t%s\t%s\n' "$label" '-' "$note" >> "$summary"
  printf 'SKIP: %s — %s\n' "$label" "$note" >&2
  any_failed=1
}

require_services() {
  docker exec gbrain-part7-withdrawals-pg16 pg_isready -U postgres -d gbrain_part7_test >/dev/null &&
  docker exec gbrain-part7-withdrawals-pg16 psql -U postgres -d gbrain_part7_test -Atc "SELECT datcollate FROM pg_database WHERE datname=current_database()" | grep -Fx 'en_US.utf8' >/dev/null &&
  docker exec gbrain-part7-withdrawals-pg16 psql -U postgres -d gbrain_part7_test -Atc "SELECT extname FROM pg_extension WHERE extname IN ('vector','pg_trgm') ORDER BY extname" | diff -u <(printf 'pg_trgm\nvector\n') - &&
  docker exec gbrain-part7-withdrawals-pg16 pg_isready -h gbrain-part7-withdrawals-pgbouncer -p 5432 -U postgres -d gbrain_part7_test >/dev/null
}

# Main owns each-cut and final typecheck/verify. Do not duplicate them here unless main supplies its successful logs.
# Full test discovery is left unchanged: ordinary test/test:serial may naturally include the Part 6 held-fence file.
# Only the Part 6 capability/RLS inventory is HELD_NOT_RERUN; this runner neither edits nor filters held tests.
run_gate '00-services' 120 require_services
run_gate '02-unit' 43200 env -u DATABASE_URL -u GBRAIN_DATABASE_URL SHARDS=4 GBRAIN_TEST_MAX_CONCURRENCY=1 GBRAIN_TEST_SHARD_TIMEOUT=43200 bun --no-env-file run test
run_gate '03-serial' 14400 env -u DATABASE_URL -u GBRAIN_DATABASE_URL GBRAIN_SERIAL_POOL=1 bun --no-env-file run test:serial
run_gate '04-slow' 14400 env -u DATABASE_URL -u GBRAIN_DATABASE_URL bun --no-env-file run test:slow

# Rust addon must build at this exact tree. Resolve the actual artifact after build, then tell tests explicitly.
run_gate '07-rust-build' 3600 bun --no-env-file run rust:build
addon_path="${GBRAIN_TEST_RUST_ENGINE_ADDON:-}"
if [ -z "$addon_path" ]; then
  addon_path=$(printf '%s\n' "$repo"/rust/target/addon/gbrain_engine.*.node | head -1)
fi
if [ ! -s "$addon_path" ]; then
  record_skip '08-required-addon-missing-must-fail' 'rust build produced no usable addon; negative proof cannot establish its required failure'
  record_skip '09-rust-ordinary' 'rust addon unavailable'
  record_skip '09-rust-managed' 'rust addon unavailable'
  record_skip '10-rust-store-parity' 'rust addon unavailable'
  record_skip '11-rust-extra-parity' 'rust addon unavailable'
else
  export GBRAIN_TEST_RUST_ENGINE_ADDON="$addon_path"
  # Negative proof: move the exact resolved addon, always restore via trap, and require a guard-specific failure.
  addon_backup="$logs/$(basename "$addon_path").missing-proof"
  mv "$addon_path" "$addon_backup"
  run_gate '08-required-addon-missing-must-fail' 300 bash -c '
    set +e
    GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON="$1" bun --no-env-file test --timeout=60000 test/rust-cli-parity.serial.test.ts >"$2" 2>&1
    rc=$?
    grep -Fq "GBRAIN_TEST_REQUIRE_RUST_ADDON=1" "$2" || exit 70
    [ "$rc" -ne 0 ] || exit 71
    exit 0
  ' bash "$addon_path" "$logs/08-required-addon-missing-must-fail.detail.log"
  restore_addon
  addon_backup=''

  run_rust_parity() {
    local mode="$1"; shift
    local file label
    for file in "$repo"/test/engine-parity/*.test.ts; do
      label="09-rust-${mode}-$(basename "$file" .test.ts)"
      run_gate "$label" 900 env GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ARM=1 "$@" bun --no-env-file test --timeout=60000 "$file"
    done
  }
  run_rust_parity 'ordinary'
  run_rust_parity 'managed' GBRAIN_TEST_RUST_MANAGED=1
  run_gate '10-rust-store-parity' 1800 env GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ARM=1 bun --no-env-file test --timeout=60000 test/rust-engine-store.test.ts test/rust-engine-shell.test.ts test/rust-engine-differential.test.ts test/rust-engine-store-snapshot.test.ts
  run_gate '11-rust-extra-parity' 1800 env GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ARM=1 bun --no-env-file test --timeout=60000 test/st-write-move-parity.test.ts test/vector-embedding-parity.test.ts test/ns-read-move-parity.test.ts test/loop-members-request-abort.test.ts test/page-purge-text-sweep-parity.test.ts
fi

# E2E wrapper creates its own disposable HOME. It carries only the explicit disposable DB/pool configuration above.
run_gate '12-e2e-direct-and-pgbouncer' 43200 bash scripts/run-e2e.sh

if [ "$any_failed" -ne 0 ]; then
  printf 'FINAL STATUS: FAILED — one or more gates failed or were skipped; complete status table: %s\n' "$summary" >&2
  exit 1
fi
printf 'FINAL STATUS: PASSED — all executed gates passed; summary=%s\n' "$summary"
