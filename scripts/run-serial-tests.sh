#!/usr/bin/env bash
# scripts/run-serial-tests.sh — run *.serial.test.ts files, one bun process per
# file, POOLED across files.
#
# Serial files are tests that share file-wide state (top-level mock.module,
# module-level singletons that intentionally cross test cases) and would race
# under intra-file concurrency. Discovered via filename suffix; no annotation
# inside the file is needed.
#
# Each file gets its OWN bun process. `--max-concurrency=1` alone was not
# enough: files in the same process share the module registry, so a top-level
# `mock.module(...)` in one file leaks into the next file's imports. Per-file
# processes give true isolation — and that isolation is per-PROCESS, not
# per-machine, so separate processes run CONCURRENTLY through the pool below.
# (The previous runner executed the per-file processes strictly one-at-a-time:
# an 8.5-minute CI job whose serialization was never required by the
# quarantine contract.)
#
# Excluded by run-unit-shard.sh and run-unit-parallel.sh's parallel pass.
# Invoked separately by run-unit-parallel.sh after the parallel pass succeeds.
#
# Knobs:
#   SHARD=N/M                    weighted shard; unset runs every file
#   GBRAIN_SERIAL_POOL=N          pool width (default min(detect_cpus, 4),
#                                 then memory-adapted; 1 restores the old
#                                 fully-sequential behavior)
#   GBRAIN_SERIAL_FILE_TIMEOUT=S  wall-clock kill per file (default 300;
#                                 needs timeout/gtimeout on PATH, else no wrap)
#   GBRAIN_TEST_MEM_PER_FILE_MB   per-process memory budget (default 1536)
#   GBRAIN_TEST_NO_MEM_ADAPT=1    skip the memory clamp

set -euo pipefail

# Fixture tests that `git commit` in temp repos must not inherit the developer's
# global commit.gpgsign — a signing gpg-agent can OOM under full-suite memory
# pressure and fail the commit ("gpg: signing failed: Cannot allocate memory",
# #1696). git applies these env keys as highest-precedence config on every
# invocation in this process tree, so all child `git commit`s run unsigned.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="commit.gpgsign" GIT_CONFIG_VALUE_0="false"

# #3485: serial tests need no database — strip ambient DB URLs at this
# wrapper boundary (same four-layer guard as run-slow-tests.sh / the
# parallel runner) so the bunfig preload guard passes and nothing can
# reach a real brain.
unset DATABASE_URL GBRAIN_DATABASE_URL
SERIAL_SHARD="${SHARD:-}"
# Routing belongs to this invocation, never to tests that start nested runners.
unset SHARD
SHARD_WEIGHTS_DIR="${GBRAIN_SHARD_WEIGHTS_DIR:-}"
unset GBRAIN_SHARD_WEIGHTS_DIR
shard_n=1
shard_m=1
LANE=serial
if [ -n "$SERIAL_SHARD" ]; then
  if ! [[ "$SERIAL_SHARD" =~ ^[0-9]+/[0-9]+$ ]]; then
    echo "[serial-tests] ERROR: invalid SHARD=$SERIAL_SHARD (expected N/M)" >&2
    exit 2
  fi
  shard_n=${SERIAL_SHARD%/*}
  shard_m=${SERIAL_SHARD#*/}
  if [ "$shard_n" -lt 1 ] || [ "$shard_m" -lt 1 ] || [ "$shard_n" -gt "$shard_m" ]; then
    echo "[serial-tests] ERROR: invalid SHARD=$SERIAL_SHARD (need 1 <= N <= M)" >&2
    exit 2
  fi
  LANE="serial-$shard_n"
fi
cd "$(dirname "$0")/.."

# --dry-run-list prints the selection; --dry-run-list-exclusive prints only
# the machine-exclusive entries. Positional FILE arguments replace discovery
# (scripts/ci-ubicloud.ts dispatches explicit batches through this wrapper).
DRY_RUN_MODE=""
case "${1:-}" in
  --dry-run-list|--dry-run-list-exclusive) DRY_RUN_MODE="$1"; shift ;;
esac

. scripts/lib/test-env.sh
receipts_init serial
RECEIPT_SHARD=""
RECEIPT_OF=""
RECEIPT_TAG="all"
if [ -n "$SERIAL_SHARD" ]; then
  RECEIPT_SHARD="$shard_n"
  RECEIPT_OF="$shard_m"
  RECEIPT_TAG="s${shard_n}of${shard_m}"
fi

# ──────────────────────────────────────────────────────────────────────────
# EXCLUSIVE_FILES: files that must never run concurrently with anything else
# (machine-global state or contention-critical timing). They run sequentially
# AFTER the pool drains, without the wall-clock kill (a SIGKILL
# mid-registration could strand a real scheduled job). Growth guard:
# test/scripts/serial-files.test.ts fails when this list grows past 4
# entries — every addition needs a justification comment like the entries
# below.
# ──────────────────────────────────────────────────────────────────────────
EXCLUSIVE_FILES=(
  # launchd/cron lifecycle arc: install → self-disable → reinstall →
  # uninstall ordering against (PATH-shimmed) launchctl; the arc asserts
  # machine-level sequencing and is the flake-class canary.
  "test/autopilot-launchd-lifecycle.serial.test.ts"
  # hardenBrainRepo({installCron:true}) executes REAL launchctl/crontab
  # (src/core/brain-repo-durability.ts) — a concurrent or killed run could
  # strand a real scheduled job on the machine.
  "test/brain-durability-hook.serial.test.ts"
  # hardenBrainRepo's own scaffolding commit fires the just-installed
  # post-commit hook (background push) which races the synchronous
  # push-probe on the same bare remote ("cannot lock ref" →
  # needs_attention non-empty). The race is intra-call; pooled CPU
  # contention widens the window past what the assertions tolerate
  # (observed on a 4-vCPU CI runner, never locally). Sequential lane
  # restores master-era timing until the probe learns to retry ref-lock
  # contention.
  "test/brain-repo-durability.serial.test.ts"
  # Pins a REAL serve's answer inside the hook's 1 s IPC client timeout (Pin 3
  # and Pin 3b need an `ok` round trip). The serve answers in ~10 ms on an
  # idle machine; pooled beside three heavy files its main thread is starved
  # (160-1,200 ms with the file pinned to one core beside three CPU hogs), and
  # Pin 3b timed out at 1,008 ms in #7409's full gate.
  "test/bootstrap-hook-under-serve.serial.test.ts"
)

is_exclusive() {
  local f="$1" e
  for e in "${EXCLUSIVE_FILES[@]}"; do
    [ "$f" = "$e" ] && return 0
  done
  return 1
}

# Use while-read for portability to macOS bash 3.2 (no mapfile).
files=()
if [ "$#" -gt 0 ]; then
  files=("$@")
else
  while IFS= read -r f; do
    files+=("$f")
  done < <(find test -name '*.serial.test.ts' -not -path 'test/e2e/*' | sort)
fi

# Partition into pooled vs exclusive (exclusive entries missing from the
# discovered set are simply ignored — the list names repo files, and a
# sandbox copy of this script won't have them).
pool_files=()
exclusive_present=()
for f in ${files[@]+"${files[@]}"}; do
  if is_exclusive "$f"; then
    [ "$shard_n" -ne 1 ] || exclusive_present+=("$f")
  else
    pool_files+=("$f")
  fi
done

# One scheduler owns membership AND heaviest-first dispatch. Bad weights are
# advisory; a missing/broken scheduler is an execution error, never an empty run.
if [ "${#pool_files[@]}" -gt 0 ]; then
  selected=$(printf '%s\n' "${pool_files[@]}" | GBRAIN_SHARD_WEIGHTS_DIR="$SHARD_WEIGHTS_DIR" bun scripts/sharding.ts \
    "$shard_n" "$shard_m" --lane serial --fallback-on-error)
  pool_files=()
  if [ -n "$selected" ]; then
    while IFS= read -r f; do pool_files+=("$f"); done <<< "$selected"
  fi
fi
ordered_files=()
if [ "${#pool_files[@]}" -gt 0 ]; then ordered_files+=("${pool_files[@]}"); fi
if [ "${#exclusive_present[@]}" -gt 0 ]; then ordered_files+=("${exclusive_present[@]}"); fi
if [ "$DRY_RUN_MODE" = "--dry-run-list" ]; then
  if [ "${#ordered_files[@]}" -gt 0 ]; then printf '%s\n' "${ordered_files[@]}" | sort; fi
  exit 0
fi
if [ "$DRY_RUN_MODE" = "--dry-run-list-exclusive" ]; then
  if [ "${#exclusive_present[@]}" -gt 0 ]; then printf '%s\n' "${exclusive_present[@]}"; fi
  exit 0
fi

if [ "${#ordered_files[@]}" -gt 0 ]; then
  ensure_pglite_snapshot "serial-tests"
else
  receipt_empty "$RECEIPT_TAG" "$RECEIPT_SHARD" "$RECEIPT_OF"
fi

# ──────────────────────────────────────────────────────────────────────────
# Pool sizing: min(detect_cpus, 4) — each pooled bun process can hold a
# PGLite WASM instance (~1.5GB) — then clamped by available memory (same
# layer-1 doctrine as run-unit-parallel.sh, 4GB OS reserve).
# ──────────────────────────────────────────────────────────────────────────
POOL="${GBRAIN_SERIAL_POOL:-}"
if [ -z "$POOL" ]; then
  POOL=$(detect_cpus)
  [ "$POOL" -gt 4 ] && POOL=4
  if [ "${GBRAIN_TEST_NO_MEM_ADAPT:-0}" != "1" ]; then
    MEM_PER_FILE_MB="${GBRAIN_TEST_MEM_PER_FILE_MB:-1536}"
    AVAIL_MB=$(detect_available_mem_mb)
    if [ "${AVAIL_MB:-0}" -gt 0 ] 2>/dev/null; then
      BUDGET_MB=$((AVAIL_MB - 4096))
      [ "$BUDGET_MB" -lt "$MEM_PER_FILE_MB" ] && BUDGET_MB="$MEM_PER_FILE_MB"
      MAX_POOL=$((BUDGET_MB / MEM_PER_FILE_MB))
      [ "$MAX_POOL" -lt 1 ] && MAX_POOL=1
      [ "$POOL" -gt "$MAX_POOL" ] && POOL="$MAX_POOL"
    fi
  fi
fi
if ! printf '%s' "$POOL" | grep -qE '^[0-9]+$' || [ "$POOL" -lt 1 ]; then
  echo "[serial-tests] ERROR: invalid pool size: $POOL" >&2
  exit 2
fi

# Wall-clock kill per pooled file: contains the exit-hang class (a bun
# process that finishes its tests but never exits). SIGTERM first, SIGKILL
# after a grace period (`timeout -k`). macOS without coreutils has neither
# binary — run unwrapped there (CI is Linux and always wraps).
PER_FILE_TIMEOUT="${GBRAIN_SERIAL_FILE_TIMEOUT:-300}"
TIMEOUT_BIN=""
command -v timeout >/dev/null 2>&1 && TIMEOUT_BIN="timeout"
[ -z "$TIMEOUT_BIN" ] && command -v gtimeout >/dev/null 2>&1 && TIMEOUT_BIN="gtimeout"

LOG_DIR=$(mktemp -d "${TMPDIR:-/tmp}/gbrain-serial.XXXXXX")
RUN_SHA=$(git rev-parse HEAD 2>/dev/null || echo "${GITHUB_SHA:-unknown}")
if [ "${#ordered_files[@]}" -gt 0 ]; then
  printf '%s\n' "${ordered_files[@]}" > "$LOG_DIR/selected.txt"
else
  : > "$LOG_DIR/selected.txt"
fi
if [ -n "${COVERAGE_DIR:-}" ]; then
  mkdir -p "$COVERAGE_DIR"
  rm -f "$COVERAGE_DIR/lane-manifest.json"
fi

now_ms() {
  local stamp
  stamp=$(date +%s%3N)
  case "$stamp" in
    *[!0-9]*|'') bun -e 'console.log(Date.now())' ;;
    *) printf '%s\n' "$stamp" ;;
  esac
}

# Every attempt has its own files; concurrent workers never append shared JSON.
# The parent assembles one artifact on success, failure, or cancellation.
write_timings() {
  local final_rc="$1"
  mkdir -p .context 2>/dev/null || return 0
  bun -e '
    const fs = require("fs"), path = require("path");
    const [dir, lane, sha, finalRc, timeout] = process.argv.slice(1);
    const read = (name) => { try { return fs.readFileSync(path.join(dir, name), "utf8").trim(); } catch { return ""; } };
    const selected = read("selected.txt").split("\n").filter(Boolean);
    const byFile = new Map(selected.map(file => [file, []]));
    for (const name of fs.readdirSync(dir).filter(n => /^\d+\.file$/.test(n)).sort((a,b) => parseInt(a)-parseInt(b))) {
      const key = name.slice(0, -5), file = read(name), rawExit = read(key + ".exit");
      const exitCode = rawExit === "" ? null : Number(rawExit);
      const rawMs = read(key + ".duration-ms"), start = Number(read(key + ".start-ms"));
      const durationMs = rawMs ? Number(rawMs) : start ? Math.max(0, Date.now() - start) : null;
      const status = exitCode === 0 ? "pass" : exitCode === null ? "cancelled"
        : exitCode === 124 || (exitCode === 137 && durationMs >= Number(timeout) * 1000) ? "timeout"
        : exitCode === 137 || exitCode === 143 ? "external-kill" : "fail";
      const attempts = byFile.get(file) ?? [];
      attempts.push({ attempt: attempts.length + 1, durationMs, status, exitCode });
      byFile.set(file, attempts);
    }
    const files = [...byFile].map(([file, attempts]) => {
      const last = attempts.at(-1);
      return { file, durationMs: last?.durationMs ?? null, status: last?.status ?? "not-run", attempts };
    });
    const result = { version: 1, lane, sha, complete: Number(finalRc) === 0, files };
    const out = ".context/serial-timings.json";
    fs.writeFileSync(out + ".tmp", JSON.stringify(result, null, 2) + "\n");
    fs.renameSync(out + ".tmp", out);
  ' "$LOG_DIR" "$LANE" "$RUN_SHA" "$final_rc" "$PER_FILE_TIMEOUT" || \
    echo "[serial-tests] warning: could not write timing artifact" >&2
}

running_exclusive=0
handle_interrupt() {
  local code="$1" pid children="" roots=""
  trap '' INT TERM
  collect_descendants() {
    local child
    for child in $(pgrep -P "$1" 2>/dev/null); do
      collect_descendants "$child"
      printf '%s\n' "$child"
    done
  }
  # Only live children owned by this runner: never signal by process name.
  roots=$(jobs -rp)
  for pid in $roots; do children="$children $(collect_descendants "$pid")"; done
  for pid in $children $roots; do kill -TERM "$pid" 2>/dev/null || true; done
  if [ "$running_exclusive" -eq 0 ]; then
    sleep 1
    for pid in $children $roots; do kill -KILL "$pid" 2>/dev/null || true; done
  fi
  for pid in $roots; do wait "$pid" 2>/dev/null || true; done
  exit "$code"
}
finish() {
  local code="$?"
  trap - EXIT
  write_timings "$code"
  rm -rf "$LOG_DIR"
}
trap 'handle_interrupt 130' INT
trap 'handle_interrupt 143' TERM
trap finish EXIT

if [ -n "$TIMEOUT_BIN" ]; then
  TIMEOUT_DESC="${PER_FILE_TIMEOUT}s via $TIMEOUT_BIN"
else
  TIMEOUT_DESC="none (no timeout/gtimeout on PATH)"
fi
echo "[serial-tests] ${#ordered_files[@]} file(s): pool=$POOL (${#exclusive_present[@]} exclusive), lane=$LANE, per-file timeout=$TIMEOUT_DESC"

# Per-test timeout is 120s (not the fast-loop 60s): pooled contention can
# push a 30-50s file past 60s — the same flake class the slow lane hardened
# against in v0.40.10. The literal `bun test --max-concurrency=1` below is
# contract-pinned by test/scripts/serial-files.test.ts.
run_one_file() {
  # $1 file, $2 log path, $3 exit-sentinel path, $4 wrap ("wrap"|"nowrap"),
  # $5 receipt kind (primary|rescue; default primary)
  local f="$1" log="$2" exitf="$3" wrap="$4" kind="${5:-primary}" rc=0
  local key="${log%.log}" started finished
  printf '%s\n' "$f" > "$key.file"
  started=$(now_ms)
  printf '%s\n' "$started" > "$key.start-ms"
  # COVERAGE_DIR (opt-in): every bun process needs its OWN coverage dir — a
  # second process reusing a dir OVERWRITES lcov.info. The log basename is
  # unique per file (pool idx / exclusive i), so it keys the dir. Empty/unset
  # COVERAGE_DIR leaves the exec line byte-identical to pre-coverage behavior.
  local cov_args=()
  if [ -n "${COVERAGE_DIR:-}" ]; then
    local cov_key
    cov_key=$(basename "$log" .log)
    cov_args=(--coverage --coverage-reporter=lcov --coverage-dir="$COVERAGE_DIR/serial-$cov_key")
  fi
  receipt_begin "$kind" "$RECEIPT_TAG-$(basename "$log" .log)" "$RECEIPT_SHARD" "$RECEIPT_OF" "" "$f"
  if [ "$wrap" = "wrap" ] && [ -n "$TIMEOUT_BIN" ]; then
    "$TIMEOUT_BIN" -k 15 "$PER_FILE_TIMEOUT" \
      bun test --max-concurrency=1 --timeout=120000 ${cov_args[@]+"${cov_args[@]}"} ${RECEIPT_ARGS[@]+"${RECEIPT_ARGS[@]}"} "$f" > "$log" 2>&1 || rc=$?
  else
    bun test --max-concurrency=1 --timeout=120000 ${cov_args[@]+"${cov_args[@]}"} ${RECEIPT_ARGS[@]+"${RECEIPT_ARGS[@]}"} "$f" > "$log" 2>&1 || rc=$?
  fi
  receipt_end "$rc"
  echo "$rc" > "$exitf"
  finished=$(now_ms)
  echo "$((finished - started))" > "$key.duration-ms"
  echo "$(((finished - started) / 1000))" > "$key.dur"
}

start_epoch=$(date +%s)
idx=0
if [ "${#pool_files[@]}" -gt 0 ]; then
  for f in "${pool_files[@]}"; do
    while [ "$(jobs -rp | wc -l | tr -d ' ')" -ge "$POOL" ]; do
      # 0.05s granularity: at 0.2s the dispatch loop idled ~15% of a full
      # serial run in aggregate poll latency across 200+ dispatches.
      sleep 0.05
    done
    (
      run_one_file "$f" "$LOG_DIR/$idx.log" "$LOG_DIR/$idx.exit" "wrap"
    ) &
    idx=$((idx + 1))
  done
  wait
fi

# Exclusive lane: sequential, unwrapped (see EXCLUSIVE_FILES comment).
if [ "${#exclusive_present[@]}" -gt 0 ]; then
  for f in "${exclusive_present[@]}"; do
    running_exclusive=1
    run_one_file "$f" "$LOG_DIR/$idx.log" "$LOG_DIR/$idx.exit" "nowrap" &
    wait "$!"
    running_exclusive=0
    idx=$((idx + 1))
  done
fi

# ──────────────────────────────────────────────────────────────────────────
# Aggregate from the exit sentinels.
#   exit 0                → pass
#   exit 124              → killed by the per-file wall-clock timeout (real
#                           failure: the exit-hang class this cap exists for)
#   exit 143 / 137, or a  → EXTERNAL-KILL class: a stray SIGTERM/SIGKILL from
#   missing sentinel        outside this runner (sibling workspaces' process
#                           cleanup, memory jetsam — the same class
#                           run-unit-parallel.sh rescues). Queued for ONE
#                           sequential rescue re-run below; a rescue that
#                           fails again is a real failure. Never a silent pass.
#   anything else         → real failure
# ──────────────────────────────────────────────────────────────────────────
fail_count=0
failed_files=()
rescue_files=()
# Aggregate pass count across pooled files, re-emitted below in bun's own
# " N pass" summary format so run-unit-parallel.sh's headline counter
# (bun_summary_count) still sees the serial suite's tests. Failing files'
# logs are cat'ed raw (their " N pass/fail" lines land in the stream
# directly), so only PASSING files accumulate here — no double counting.
pass_total=0
i=0
for f in ${ordered_files[@]+"${ordered_files[@]}"}; do
  dur="?"
  [ -f "$LOG_DIR/$i.dur" ] && dur=$(cat "$LOG_DIR/$i.dur")
  if [ ! -f "$LOG_DIR/$i.exit" ]; then
    echo "[serial-tests] KILLED ${dur}s $f — missing exit sentinel (external kill/OOM) — queued for serial rescue" >&2
    rescue_files+=("$f")
  else
    rc=$(cat "$LOG_DIR/$i.exit")
    if [ "$rc" = "0" ]; then
      summary=$(grep -E '^ *[0-9]+ pass' "$LOG_DIR/$i.log" | tail -1 | tr -d ' ' || true)
      n=$(printf '%s' "$summary" | grep -oE '^[0-9]+' || echo 0)
      pass_total=$((pass_total + n))
      echo "[serial-tests] PASS ${dur}s $f ${summary:+($summary)}"
    elif [ "$rc" = "137" ] && [ "$dur" != "?" ] && [ "$dur" -ge "$PER_FILE_TIMEOUT" ] 2>/dev/null; then
      # 137 with full duration = OUR timeout's SIGKILL escalation (a hang
      # that ignored SIGTERM), not an external kill — a real failure; a
      # rescue re-run would just re-hang for another ~315s.
      echo "[serial-tests] FAIL ${dur}s $f — exit 137 (hang survived SIGTERM; killed by ${PER_FILE_TIMEOUT}s per-file timeout)" >&2
      cat "$LOG_DIR/$i.log" >&2
      fail_count=$((fail_count + 1))
      failed_files+=("$f")
    elif [ "$rc" = "143" ] || [ "$rc" = "137" ]; then
      echo "[serial-tests] KILLED ${dur}s $f — exit $rc (external SIGTERM/SIGKILL) — queued for serial rescue" >&2
      rescue_files+=("$f")
    else
      note=""
      [ "$rc" = "124" ] && note=" (killed by ${PER_FILE_TIMEOUT}s per-file timeout)"
      echo "[serial-tests] FAIL ${dur}s $f — exit $rc$note" >&2
      cat "$LOG_DIR/$i.log" >&2
      fail_count=$((fail_count + 1))
      failed_files+=("$f")
    fi
  fi
  i=$((i + 1))
done

# Rescue pass: one sequential, unpooled re-run per externally-killed file.
# Phantoms pass here and the run stays green (with a rescue note); real
# failures fail again and go red. Mirrors run-unit-parallel.sh's doctrine.
if [ "${#rescue_files[@]}" -gt 0 ]; then
  echo "[serial-tests] rescue pass: ${#rescue_files[@]} externally-killed file(s), re-running serially" >&2
  for f in "${rescue_files[@]}"; do
    # Exclusive-lane files keep their no-kill contract on rescue too (the
    # lane exists because a SIGKILL mid-registration strands real state).
    wrap_mode="wrap"
    is_exclusive "$f" && wrap_mode="nowrap"
    s=$(date +%s)
    [ "$wrap_mode" != "nowrap" ] || running_exclusive=1
    run_one_file "$f" "$LOG_DIR/$i.log" "$LOG_DIR/$i.exit" "$wrap_mode" rescue &
    wait "$!"
    running_exclusive=0
    e=$(date +%s)
    rc=$(cat "$LOG_DIR/$i.exit" 2>/dev/null || echo 1)
    if [ "$rc" = "0" ]; then
      summary=$(grep -E '^ *[0-9]+ pass' "$LOG_DIR/$i.log" | tail -1 | tr -d ' ' || true)
      n=$(printf '%s' "$summary" | grep -oE '^[0-9]+' || echo 0)
      pass_total=$((pass_total + n))
      echo "[serial-tests] PASS $((e - s))s $f ${summary:+($summary)} (rescued: external-kill phantom)"
    else
      echo "[serial-tests] FAIL $((e - s))s $f — exit $rc on rescue re-run" >&2
      cat "$LOG_DIR/$i.log" >&2
      fail_count=$((fail_count + 1))
      failed_files+=("$f")
    fi
    i=$((i + 1))
  done
fi

# Slowest-file table: feeds flake triage + future weight mining.
echo "[serial-tests] slowest files:"
i=0
for f in ${ordered_files[@]+"${ordered_files[@]}"}; do
  [ -f "$LOG_DIR/$i.dur" ] && echo "$(cat "$LOG_DIR/$i.dur") $f"
  i=$((i + 1))
done | sort -rn | awk 'NR<=10' | sed 's/^/  /'

# Bank the FULL per-file duration table before the tmpdir EXIT trap destroys
# it — the timing input for cached serial-weights.json (workspace-local,
# gitignored, overwritten per run).
if mkdir -p .context 2>/dev/null; then
  {
    di=0
    for f in ${ordered_files[@]+"${ordered_files[@]}"}; do
      [ -f "$LOG_DIR/$di.dur" ] && echo "$(cat "$LOG_DIR/$di.dur") $f"
      di=$((di + 1))
    done
  } > .context/serial-durations.txt 2>/dev/null || true
fi

total_epoch=$(( $(date +%s) - start_epoch ))
if [ "$fail_count" -gt 0 ]; then
  echo "" >&2
  echo "[serial-tests] $fail_count file(s) failed (${total_epoch}s total):" >&2
  for f in "${failed_files[@]}"; do
    echo "  - $f" >&2
  done
  exit 1
fi
# Lane manifest: written ONLY on a fully green run (complete:true means the
# lcov data represents every serial file). merge-lcov.ts's --manifest-expect
# treats a missing manifest as a degraded lane.
if [ -n "${COVERAGE_DIR:-}" ]; then
  LCOV_COUNT=$(find "$COVERAGE_DIR" -name 'lcov.info' 2>/dev/null | grep -c '^' || true)
  printf '{"lane":"%s","sha":"%s","lcovCount":%s,"complete":true}\n' \
    "$LANE" "$RUN_SHA" "${LCOV_COUNT:-0}" > "$COVERAGE_DIR/lane-manifest.json"
fi
# bun-summary-format aggregate: run-unit-parallel.sh's headline counter
# (bun_summary_count awk: $1 numeric, $2 == "pass") reads this line — without
# it the serial suite's tests vanish from `bun run test`'s pass=N banner.
echo " $pass_total pass"
echo "[serial-tests] all ${#ordered_files[@]} file(s) passed in ${total_epoch}s (pool=$POOL)"
