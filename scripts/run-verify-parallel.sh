#!/usr/bin/env bash
# scripts/run-verify-parallel.sh — parallel verify dispatcher.
#
# Runs the verify checks (privacy, jsonb, source-id, … + typecheck +
# admin-build) as background jobs through a bounded pool, then the
# self-timed SOLO_CHECKS one at a time, waits for all, aggregates exit codes,
# surfaces failed-check name + tail of its log to stderr. The CHECKS array
# plus SOLO_CHECKS below are the single source of truth for what runs (50+
# checks; count them, don't trust prose).
#
# Replaces the sequential `&&`-chain in package.json's `verify` script.
# Wallclock: the pool makespan (the longest check, typecheck, dominates) plus
# the solo phase (the guard self-test alone, ~15-19 s).
#
# Usage:
#   bash scripts/run-verify-parallel.sh              # run every CHECK below
#   bash scripts/run-verify-parallel.sh --dry-list   # print check list, exit
#
# Env overrides:
#   GBRAIN_VERIFY_TIMEOUT       per-check wallclock cap, seconds (default 120)
#   GBRAIN_VERIFY_SKIP_TYPECHECK=1  leave typecheck out: test.yml's typecheck job
#                               runs tsc in parallel under its own measured timeout
#   GBRAIN_VERIFY_LOG_DIR       where to write per-check logs (default tempdir,
#                               removed on success and kept on failure)
#   GBRAIN_TEST_RECEIPT_DIR     also write the verify receipt (X2): one JUnit
#                               testcase per check with its real outcome
#
# Outcomes: every check is recorded as pass, shown, fail, timeout or skip in
# <log dir>/outcomes.tsv and in the receipt. A check that exits 0 without
# checking anything (its subject is absent) must print a line starting with
# `GBRAIN_CHECK_SKIPPED: <reason>`; the recorder reads that marker, so a
# self-skip is never counted as a pass.
#
# Shown, not blocking: a check named in SHOWN_CHECKS that found only problems
# we can undo exits 1 and prints `GBRAIN_CHECK_SHOWN: <fix>` as its last line.
# The run lists it with its fix at the end and goes on. Every other nonzero
# exit stops the run: a crash, a timeout, a check that left no exit code, an
# input the check could not read, a missing marker, or a marker from a check that is not in SHOWN_CHECKS.
#
# Exit codes:
#   0   no check failed (shown and skipped checks are listed)
#   1   one or more checks failed (full details in stderr)
#   2   usage error / no checks defined

set -uo pipefail

cd "$(dirname "$0")/.."

# detect_cpus + ensure_pglite_snapshot (the PGLite-booting eval checks use
# the snapshot fast-path when the shape matches).
. scripts/lib/test-env.sh
receipts_init verify || exit 2

# ──────────────────────────────────────────────────────────────────────────
# Checks to run. Each entry is a bun-script name (the `package.json`
# "scripts" key), invoked as `bun run <name>`.
#
# ORDER MATTERS for wallclock: the spawn loop below is capped at
# GBRAIN_VERIFY_MAX_PARALLEL workers, so the heaviest checks go FIRST
# (LPT-style — makespan ≈ max(longest check, total/POOL)). The heavy block:
# typecheck (tsc), two `cp -R src` + `bun build --compile` binary builds,
# the admin vite+tsc build, the fuzz bundles, the PGLite-booting eval
# checks, and the whole-tree greps. Everything after is sub-second; that tail
# keeps its historical order for grep-ability. The guard self-test is not
# here: it times itself, so it runs in SOLO_CHECKS below.
#
# To add a check: add one line to the right block of CHECKS (a plain list).
# To skip in CI temporarily, comment the line — the runner doesn't care
# about count.
# ──────────────────────────────────────────────────────────────────────────
CHECKS=(
  # ── heavy (longest-first) ──
  "typecheck"
  "check:admin-build"
  # #7126: src/admin-embedded.ts embeds exactly the committed admin/dist; the
  # admin build above writes a throwaway directory, so it cannot catch this.
  "check:admin-embedded"
  "check:wasm"
  "check:pglite-embedded"
  # gbrain's bundled skills survive bun build --compile byte-identical (GBRA-194).
  "check:skills-embedded"
  # HEIC + AVIF decoders survive bun build --compile (~0.6s: the smoketest
  # bundles a handful of modules, not the CLI).
  "check:image-decoders"
  "check:fuzz-purity"
  # B4 (test-gap wave 2): runtime-reachability walk over src/** — hard-fails
  # true orphans (unreachable from every entrypoint AND every test) and any
  # test-only module without a reasoned PERMITTED_TEST_ONLY entry. ~1s.
  "check:orphan-modules"
  # agent contract v1 (A2): generated docs/guides/error-codes.md matches the registry
  "check:error-codes"
  # internal/docs/designs/rust-engine/status.md matches the Rust member table and status-inputs.json
  "check:rust-engine-status"
  # #5575 ENG-16: write-gate detector patterns are bounded and window-safe
  "check:write-gate-regex"
  # agent contract v1 scanner (B9): shrink-only per-rule baselines
  "check:agent-contract"
  # No-op placeholder assertions (expect(true).toBe(true) and friends) in
  # test/**/*.test.ts; TypeScript AST scan, ~3s over the full corpus.
  "check:test-placeholders"
  # check:eval-chronicle deliberately NOT here (GBRA-47 E7), same reason as
  # the canary below: test/eval-chronicle.test.ts calls the identical
  # runChronicleEval in the unit matrix with the same exact 6/6 gate, and a
  # mutation of getLastSeen fails both owners. The package script remains
  # for on-demand runs.
  # check:eval-canary deliberately NOT here: test/eval-canary.test.ts spawns
  # the identical scripts/run-eval-canary.ts in the unit matrix, and in CI the
  # verify job and the matrix always run together (same workflow, same cache
  # gate) — keeping it in verify was pure double work plus this battery's
  # worst 120s-timeout flake exposure (two extra PGLite boots under a
  # saturated pool). The package script `check:eval-canary` remains for
  # on-demand runs; local `verify`-only callers lose the canary, local
  # `bun run test` keeps it.
  "check:bootstrap-templates"
  "check:skill-brain-first"
  # A-NEW-3: bundled SKILL.md files pass the shared-skill publication parser.
  "check:skill-publication"
  # GBRA-225: skill drift against the live CLI surface, and per-skill size ceilings.
  "check:skill-health"
  "check:conversation-parser"
  "check:resolver"
  "check:privacy"
  "check:test-names"
  # A test that opens a changelog.d fragment by name breaks on the release commit.
  "check:test-fragment-reads"
  "check:test-isolation"
  # D7: a test that gates execution on a GBRAIN_* opt-in the operator-env
  # preload strips is a silent skip; TS AST scan, ~2s.
  "check:test-env-opt-ins"
  # Guard against hardcoded 2026-/2027- literals on expiry/cutoff fields in test/.
  "check:test-expiry-clocks"
  # D8: every DATABASE_URL-gated PostgreSQL arm outside test/e2e/ runs in a
  # named Postgres lane (TS AST).
  "check:postgres-lanes"
  # GST-4937: generated CI shard-weight JSONs belong in CI cache/artifacts, not git.
  "check:no-committed-shard-weights"
  # X1 (wave 9 lane A): every recipe model is priced or marked unpriced_models.
  "check:recipe-pricing"
  # ── light tail (sub-second greps; historical order) ──
  "check:proposal-pii"
  "check:jsonb"
  # Positional $N::jsonb + JSON.stringify double-encode (AST-lite, ~0.2s).
  "check:jsonb-params"
  "check:search-path"
  "check:source-id-projection"
  "check:source-config-leak"
  "check:progress"
  "check:no-tracked-symlinks"
  "check:admin-scope-drift"
  "check:cli-exec"
  "check:system-of-record"
  "check:eval-glossary"
  "check:tool-catalog"
  "check:cli-reference"
  "check:tool-reference"
  "check:skills-manifest"
  # GBRA-225: skills.lock.history.json covers the lock and only grows.
  "check:skills-lock-history"
  # G3: once skills/moved-skills.json names a destination, no unlisted skill folder.
  "check:moved-skills"
  "check:no-pii-agent-voice"
  "check:synthetic-corpus-privacy"
  "check:operations-filter-bypass"
  "check:gateway-routed"
  "check:worker-pool-atomicity"
  "check:doc-history"
  # GST-2548: documented scripts/ and test/ paths exist. The unit and census
  # lanes skip a doc-only pull request; verify does not.
  "check:docs-repo-paths"
  "check:fixture-privacy"
  "check:source-scope-onboard"
  "check:getpage-scope"
  "check:relative-dotdot"
  "check:origin-assignment"
  "check:no-double-retry"
  "check:batch-audit-site"
  "check:engine-dynamic-import"
  "check:file-url-pathname"
  "check:grok-pin"
  "check:opencode-pin"
  "check:pin-doc-privacy"
  "check:worker-lock-renewal-shape"
  "check:bootstrap-tag"
  "check:install-ref"
  "check:openclaw-plugin"
  "check:plugin-tree"
  "check:skill-refs"
  # Previously reachable ONLY from the deleted check:all (i.e. never run):
  "check:newlines"
  "check:no-legacy-getconnection"
  # Revived registered-but-never-executed guards (this pass):
  "check:pg-url-redaction"
  # Containment sprint: module-size ratchet + structural-suite freshness.
  "check:module-size"
  "check:core-guard-coverage"
  # W5 (refactor wave 1): per-function line ratchet over src/**/*.ts (TS AST,
  # ~1.5s); baseline scripts/function-size-baseline.tsv.
  "check:function-size"
  # GBRA-130: per-item catches that test an error code against a list and
  # rethrow the rest only shrink; baseline scripts/item-allowlist-catches-baseline.tsv.
  "check:item-allowlist-catches"
  # A catch that turns a failed read into an empty answer only falls; baseline
  # scripts/silent-read-catches-baseline.tsv (rules: scripts/silent-read-rules.ts).
  "check:silent-read-catches"
  # EO10 (refactor wave 1): engine-sql/ and schema-migrations/ never import
  # back up into the engine façades or migrate.ts (ESM TDZ cycles).
  "check:layering"
  # P8: provider SDKs are imported only by allowlisted modules, so every model
  # call stays observable through invokeAI (write-inference guard, call log).
  "check:ai-sdk-importers"
  # #5595/#5475: no fsync of a read-only descriptor outside src/core/fs-durable.ts
  # (Windows refuses it with EPERM).
  "check:durable-flush"
  # Wave 18b: a missing column/table reads as "pre-migration" only when the
  # handler names it (isMissingSchemaObject); broad predicates are allowlisted.
  "check:schema-error-predicates"
  # Trunk Dynamic CI: the filter runs only on pull_request and every gated job
  # keeps the fail-open !cancelled() && != 'false' form.
  "check:dynamic-ci"
  # #4992: subprocess launches go through src/core/spawn.ts (windowsHide
  # default); NOT_YET_MIGRATED is a ratchet that only shrinks.
  "check:windows-hide"
  # Goal (a) (refactor wave 1): engine SQL only shrinks; baseline
  # scripts/engine-sql-baseline.tsv.
  "check:engine-sql-ratchet"
  # D6 (docs/designs/RUST_ENGINE.md): raw SQL outside the engines and two-way
  # pglite/postgres branches only fall; baselines scripts/engine-raw-sql-baseline.tsv
  # and scripts/engine-kind-branches-baseline.tsv.
  "check:engine-raw-sql-ratchet"
  "check:engine-kind-branches"
  # A file a person also edits is rewritten through one entry point; the rows in
  # scripts/user-text-rewrites-baseline.tsv only fall.
  "check:user-text-rewrites"
  # GBRA-248 W1: world reads in src/core (loadConfig, env, fs, module state,
  # spawn, process hooks) only fall; baseline scripts/core-world-reads-baseline.tsv.
  "check:core-world-reads"
  # GBRA-161: derived-retire writers only shrink; reviewed ceilings in
  # docs/architecture/derived-census.tsv.
  "check:derived-census"
  # Wave B segmented storage (spec 1.5 layer 4): whole-body page readers only
  # shrink; baseline scripts/page-body-readers-baseline.tsv.
  "check:page-body-readers"
  # Wave B large pages: every content_chunks reader applies the chunk-visibility
  # predicate or carries a reason; baseline scripts/chunk-visibility-baseline.tsv only shrinks.
  "check:chunk-visibility"
  # CQ3 / EO17 (refactor wave 1): engine-sql splices only constant text, no
  # composed $n, no expanded IN lists.
  "check:engine-sql-dynamic"
  # #9192: a migration that changes what the page revision trigger watches empties search until the rebuild.
  "check:migration-projection"
  # GBRA-218: the remote-privacy relaxations are read only in private-visibility.ts.
  "check:remote-privacy-reads"
  # EO4 (refactor wave 1): RLS read brands stay unforgeable; brand factories
  # importable only from their allowlists (never src/core/ops/**).
  "check:engine-sql-brands"
  # A17 (refactor wave 1, W4 sync): SyncRun mutable fields are read/written
  # only as run.<field> over src/commands/sync/ (no destructuring or aliasing).
  "check:sync-run-state"
  "check:schema-migrations"
  "check:schema-fresh"
  "check:pglite-fresh-schema"
  # W7 (refactor wave 1): workflow phrases the wave retired stay out of the
  # docs agents follow (CLAUDE.md, AGENTS.md, CONTRIBUTING.md, docs/, skills/).
  "check:retired-phrases"
  # #6530: skills, recipes, templates, docs, plugin trees and agent docs never
  # teach git pull --rebase, stash, autostash, repo-wide add/commit, reset
  # --hard or a bare/force push for a shared brain checkout (~0.5s).
  "check:shared-tree-git"
  "check:schema-migration-order"
  # A since: 'TBD' BEHAVIOR_CHANGES row never ships: refused on a stamped tree
  # (VERSION has a CHANGELOG header and differs from origin/master's) and on master.
  "check:behavior-since"
  # Stable's promise (docs/STABILITY.md): a documented command, flag, MCP tool, config key or exit code the base has
  # leaves only through a matured deprecations.d record; new behavior-changes.d rows carry kind:.
  "check:public-surface"
  # CHANGELOG.md keeps every release heading origin/master has (a cut file is refused).
  "check:changelog-headings"
  # README.md does not grow in line count on feature PRs without an explicit readme-edit opt-in.
  "check:readme-append"
  "check:structural-manifest"
  # Every generated artifact's freshness in one place (GBRA-47 B8); its Fix
  # line is `bun run regen:all`, the same code path that regenerates them.
  "check:regen-all"
  # v0.50.5.0 security wave: compiled binaries must not autoload a cwd bunfig.toml.
  "check:compile-autoload"
  # The vendored postgres driver's three copies equal pinned upstream plus its patch (networked; a recorded skip offline).
  "check:vendor-postgres"
)

# ──────────────────────────────────────────────────────────────────────────
# Solo checks: a check that enforces its OWN wall-clock budget runs here, one
# at a time, after the pool above has drained, with the whole machine. In the
# pool its budget measured the neighbours: on the 8-vCPU verify runner the
# guard self-test (15-19 s alone) crossed its 30 s budget beside typecheck and
# the binary builds (31 s, job 111694069284; 32 s on macOS 26). Everything
# else belongs in CHECKS; add here only a check that times itself.
# ──────────────────────────────────────────────────────────────────────────
SOLO_CHECKS=(
  # W0 fix-wave (Tier-1 #11): guard self-tests — every scanner guard proves it
  # can fail (bad fixture → exit 1) before it counts as coverage. Registry:
  # scripts/guards-manifest.tsv (package.json's stale `check:all` copy deleted).
  # Budget: 30 s wall clock (scripts/guard-self-test.sh BUDGET_SECONDS).
  "check:guard-self-test"
)

# ──────────────────────────────────────────────────────────────────────────
# Checks whose findings are shown instead of stopping the run, because being
# wrong about them loses nothing for good: wording, sizes, counts, generated
# docs, test hygiene. A check that guards data, access, money, releases or
# anything else with no way back never goes here whole (docs/ci-guards.md#shown-checks).
# ──────────────────────────────────────────────────────────────────────────
SHOWN_CHECKS=(
  "check:fuzz-purity"
  "check:error-codes"
  "check:skill-brain-first"
  "check:skill-health"
  "check:resolver"
  "check:test-fragment-reads"
  "check:test-isolation"
  "check:test-expiry-clocks"
  "check:no-committed-shard-weights"
  "check:progress"
  "check:eval-glossary"
  "check:tool-catalog"
  "check:cli-reference"
  "check:tool-reference"
  "check:moved-skills"
  "check:doc-history"
  "check:docs-repo-paths"
  "check:no-double-retry"
  "check:batch-audit-site"
  "check:engine-dynamic-import"
  "check:file-url-pathname"
  "check:newlines"
  "check:module-size"
  "check:function-size"
  "check:item-allowlist-catches"
  "check:windows-hide"
  "check:engine-sql-ratchet"
  "check:engine-raw-sql-ratchet"
  "check:engine-kind-branches"
  "check:core-world-reads"
  "check:retired-phrases"
  "check:behavior-since"
  "check:changelog-headings"
  "check:readme-append"
  "check:structural-manifest"
  # Mixed checks: shown only when every finding in the run is of the undoable kind;
  # the script leaves the marker out as soon as one is not (docs/ci-guards.md#mixed-checks).
  "check:regen-all"
  "check:public-surface"
  "check:rust-engine-status"
  "check:agent-contract"
  "check:test-env-opt-ins"
  "check:install-ref"
  "check:skill-refs"
  "check:layering"
  "check:bootstrap-templates"
  "check:compile-autoload"
  "check:guard-self-test"
)

if [ "${GBRAIN_VERIFY_SKIP_TYPECHECK:-}" = "1" ]; then
  KEPT=()
  for c in "${CHECKS[@]}"; do [ "$c" = "typecheck" ] || KEPT+=("$c"); done
  CHECKS=("${KEPT[@]}")
fi
ALL_CHECKS=("${CHECKS[@]}" "${SOLO_CHECKS[@]}")

if [ "${#CHECKS[@]}" -eq 0 ]; then
  echo "ERROR: no checks defined in run-verify-parallel.sh" >&2
  exit 2
fi

# Dry-run path: list checks, exit. Used by tests + ops debugging.
if [ "${1:-}" = "--dry-list" ]; then
  printf '%s\n' "${ALL_CHECKS[@]}"
  exit 0
fi

if [ "$#" -gt 0 ] && [ "${1:-}" != "" ]; then
  echo "ERROR: unknown arg: $1" >&2
  echo "usage: bash scripts/run-verify-parallel.sh [--dry-list]" >&2
  exit 2
fi

TIMEOUT="${GBRAIN_VERIFY_TIMEOUT:-120}"

# Per-check temp dir. Each check gets its own subdir so writes can't race
# on shared scratch state (the checks themselves are read-only — they grep
# the working tree — but defense-in-depth.)
if [ -n "${GBRAIN_VERIFY_LOG_DIR:-}" ]; then
  LOG_DIR="$GBRAIN_VERIFY_LOG_DIR"
  mkdir -p "$LOG_DIR" || { echo "ERROR: cannot create $LOG_DIR" >&2; exit 2; }
else
  LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gbrain-verify-XXXXXX")"
  KEEP_LOGS=0
  trap '[ "$KEEP_LOGS" = "1" ] || rm -rf "$LOG_DIR"' EXIT
fi

# A record left by an earlier run in the same log dir would stand in for this one.
for c in "${ALL_CHECKS[@]}"; do
  for f in "$LOG_DIR/${c//:/_}".{log,exit,seconds}; do
    if rm -f "$f" 2>/dev/null && [ ! -e "$f" ]; then continue; fi
    echo "ERROR: cannot remove $f left by an earlier run; use an empty GBRAIN_VERIFY_LOG_DIR" >&2
    exit 2
  done
done
if ! : > "$LOG_DIR/outcomes.tsv"; then echo "ERROR: cannot write to $LOG_DIR" >&2; exit 2; fi

# Resolve `timeout` for per-check wallclock cap. macOS doesn't ship one;
# brew coreutils provides `gtimeout`. If neither is available, fall back to
# bg-pid + sleep-cap (slightly less reliable but still bounded).
TIMEOUT_BIN=""
if command -v gtimeout >/dev/null 2>&1; then TIMEOUT_BIN="gtimeout"
elif command -v timeout >/dev/null 2>&1; then TIMEOUT_BIN="timeout"
fi

# Bounded worker pool. Unbounded fan-out ran two `cp -R src` +
# `bun build --compile` builds, the admin vite build, tsc, and ~40 greps
# simultaneously on a 4-vCPU CI runner — pushing slow checks into the
# 120s per-check timeout (the documented flake class on slower hosts).
# Default = detect_cpus so a many-core dev machine keeps its wide fan-out;
# escape hatch: GBRAIN_VERIFY_MAX_PARALLEL=999.
MAX_PAR="${GBRAIN_VERIFY_MAX_PARALLEL:-$(detect_cpus)}"
if ! printf '%s' "$MAX_PAR" | grep -qE '^[0-9]+$' || [ "$MAX_PAR" -lt 1 ]; then
  echo "ERROR: invalid GBRAIN_VERIFY_MAX_PARALLEL: $MAX_PAR" >&2
  exit 2
fi

ensure_pglite_snapshot "verify-parallel"

START_TS=$(date +%s)
echo "[verify-parallel] running ${#ALL_CHECKS[@]} checks: ${#CHECKS[@]} in the pool, then ${#SOLO_CHECKS[@]} solo (pool=$MAX_PAR, timeout=${TIMEOUT}s, logs=$LOG_DIR)" >&2

# ──────────────────────────────────────────────────────────────────────────
# Spawn one background process per check. Each child captures its own exit
# code into a sentinel file under $LOG_DIR/<safe-name>.exit; the parent
# never trusts `wait`'s aggregate value because that maps to last-spawned.
#
# safe_name: turn `check:privacy` into `check_privacy` so it fits a filename
# without escaping.
# ──────────────────────────────────────────────────────────────────────────
PIDS=()
SAFE_NAMES=()
spawn_check() {
  c="$1"
  safe="${c//:/_}"
  SAFE_NAMES+=("$safe")
  LOG_FILE="$LOG_DIR/$safe.log"
  EXIT_FILE="$LOG_DIR/$safe.exit"
  (
    started=$(date +%s)
    if [ -n "$TIMEOUT_BIN" ]; then
      "$TIMEOUT_BIN" "${TIMEOUT}s" bun run "$c" > "$LOG_FILE" 2>&1
      rc=$?
    else
      bun run "$c" > "$LOG_FILE" 2>&1 &
      pid=$!
      # The watchdog owns no caller pipes (an orphaned sleep holding stdout
      # stalled spawnSync callers for the whole $TIMEOUT). Each of its sleeps
      # runs through `nap`: on TERM the watchdog kills that sleep and waits for
      # it, so the sleep is gone before the watchdog exits and before the
      # `wait "$cap_pid"` below returns. A TERM that lands between forking a
      # sleep and recording its pid only sets `stop`, acted on once the pid is
      # known (bash 3.2 has no signal masking).
      ( nap() {
          stop=
          trap 'stop=1' TERM
          sleep "$1" & n=$!
          trap 'kill "$n" 2>/dev/null; wait "$n" 2>/dev/null; exit 0' TERM
          if [ -n "$stop" ]; then kill "$n" 2>/dev/null; wait "$n" 2>/dev/null; exit 0; fi
          wait "$n"
        }
        nap "$TIMEOUT" && kill -TERM "$pid" 2>/dev/null && \
          nap 5 && kill -KILL "$pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
      cap_pid=$!
      wait "$pid" 2>/dev/null
      # Capture the check's exit code from ITS `wait`, before any watchdog
      # teardown runs. The teardown commands below overwrite $? — the killed
      # watchdog reports 143 — which used to get stamped into every sentinel
      # on machines with no gtimeout/timeout: verify reported pass=0
      # fail=<all> while every per-check log said OK.
      rc=$?
      # Reap the watchdog's `sleep` child too (pkill -P), then the watchdog.
      # Killing only the subshell leaves the sleep orphaned until $TIMEOUT
      # elapses — same quirk the heartbeat cleanup in run-unit-parallel.sh
      # works around; CI's orphan-process sweep flags those.
      pkill -P "$cap_pid" 2>/dev/null
      kill "$cap_pid" 2>/dev/null
      wait "$cap_pid" 2>/dev/null
      # A check that traps the TERM picks its own exit code; the deadline still passed.
      [ $(( $(date +%s) - started )) -ge "$TIMEOUT" ] && rc=124
    fi
    echo "$(( $(date +%s) - started ))" > "$LOG_DIR/$safe.seconds"
    echo "$rc" > "$EXIT_FILE"
  ) &
  PIDS+=($!)
}

for c in "${CHECKS[@]}"; do
  # Throttle to the worker pool (bash 3.2 — no wait -n; jobs -rp reaps).
  while [ "$(jobs -rp | wc -l | tr -d ' ')" -ge "$MAX_PAR" ]; do
    sleep 0.1
  done
  spawn_check "$c"
done

# Wait for every background job. Ignore wait's aggregate exit — exit codes
# live in the sentinel files.
for pid in "${PIDS[@]}"; do wait "$pid" 2>/dev/null || true; done

# Solo phase: each SOLO_CHECKS entry runs alone after the pool has drained,
# so its own wall-clock budget measures its own work, not the heavy checks.
for c in "${SOLO_CHECKS[@]}"; do
  spawn_check "$c"
  wait "$!" 2>/dev/null || true
done

END_TS=$(date +%s)
ELAPSED=$((END_TS - START_TS))

# ──────────────────────────────────────────────────────────────────────────
# Aggregate. For each check, read its exit file; on failure, append a
# labeled block (check name + tail of log) to the failure report. Surface
# one final summary line and the report to stderr if anything failed.
# ──────────────────────────────────────────────────────────────────────────
PASS=0
FAIL=0
SKIP=0
SHOWN=0
FAIL_NAMES=()
SKIP_REPORT=""
SHOWN_LIST=""
SHOWN_REPORT=""
FAIL_REPORT=""
OUTCOMES="$LOG_DIR/outcomes.tsv"
printf 'check\toutcome\trc\tdetail\tseconds\n' > "$OUTCOMES"
xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'; }
JUNIT_CASES=""
ESC=$(printf '\033')

# Break the two spellings of a GitHub workflow command, so a replayed log can't issue one.
no_commands() { tr '\r' '\n' | sed -E -e 's/^([[:space:]]*)::/\1: :/' -e 's/##\[/# #[/g'; }

# Print the fix a check asks for when its result is only shown; fail otherwise.
# Same rule as shownFix in scripts/lib/check-shown.ts. The `error: script` line
# is `bun run`'s own report of the check's exit code.
shown_fix() {
  local name="$1" rc="$2" log="$3" last fix
  [ "$rc" = "1" ] && [ -f "$log" ] || return 1
  case " ${SHOWN_CHECKS[*]} " in *" $name "*) ;; *) return 1 ;; esac
  # bash drops NUL bytes from a variable, so a log that holds one is never shown.
  [ "$(LC_ALL=C tr -d '\000' < "$log" | wc -c)" -eq "$(wc -c < "$log")" ] || return 1
  # Bytes, not characters (LC_ALL=C, grep -a): a log no tool can decode must not hide what follows the marker.
  last=$(export LC_ALL=C; sed -e "s/$ESC\[[0-9;]*m//g" -e 's/[[:space:]]*$//' "$log" |
    grep -avE '^$|^error: script "[^"]+" exited with code 1$' | tail -1) || return 1
  case "$last" in "GBRAIN_CHECK_SHOWN: "*) ;; *) return 1 ;; esac
  fix="${last#GBRAIN_CHECK_SHOWN: }"
  printf '%s' "$fix" | LC_ALL=C grep -q '[!-~]' || return 1
  if printf '%s' "$fix" | LC_ALL=C grep -q '[[:cntrl:]]'; then return 1; fi
  printf '%s' "$fix"
}

for i in "${!ALL_CHECKS[@]}"; do
  c="${ALL_CHECKS[$i]}"
  safe="${SAFE_NAMES[$i]}"
  EXIT_FILE="$LOG_DIR/$safe.exit"
  LOG_FILE="$LOG_DIR/$safe.log"

  # No exit code on record (the worker was killed) is a failure of its own, never the check's own exit 1.
  rc=$(cat "$EXIT_FILE" 2>/dev/null) || rc=""
  case "$rc" in ''|*[!0-9]*) rc="missing" ;; esac
  secs=""
  [ -f "$LOG_DIR/$safe.seconds" ] && secs=$(cat "$LOG_DIR/$safe.seconds" 2>/dev/null)
  skip_reason=""
  if [ "$rc" = "0" ] && [ -f "$LOG_FILE" ]; then
    skip_reason=$(sed -n 's/^GBRAIN_CHECK_SKIPPED:[[:space:]]*//p' "$LOG_FILE" | head -1 | tr '\t' ' ')
    [ -n "$skip_reason" ] || ! grep -q '^GBRAIN_CHECK_SKIPPED:' "$LOG_FILE" || skip_reason="(no reason given)"
  fi

  if [ "$rc" = "0" ] && [ -n "$skip_reason" ]; then
    SKIP=$((SKIP + 1))
    SKIP_REPORT+="  $c: $skip_reason"$'\n'
    printf '%s\tskip\t0\t%s\t%s\n' "$c" "$skip_reason" "$secs" >> "$OUTCOMES"
    JUNIT_CASES+="    <testcase name=\"$c\" classname=\"verify\" file=\"verify\"><skipped message=\"$(printf '%s' "$skip_reason" | xml_escape)\" /></testcase>"$'\n'
  elif [ "$rc" = "0" ]; then
    PASS=$((PASS + 1))
    printf '%s\tpass\t0\t\t%s\n' "$c" "$secs" >> "$OUTCOMES"
    JUNIT_CASES+="    <testcase name=\"$c\" classname=\"verify\" file=\"verify\" />"$'\n'
  elif fix=$(shown_fix "$c" "$rc" "$LOG_FILE"); then
    SHOWN=$((SHOWN + 1))
    SHOWN_LIST+="  $c: $fix"$'\n'
    SHOWN_REPORT+=$'\n--- '"$c"' (shown, not blocking) ---'$'\n'"$(tail -30 "$LOG_FILE" | no_commands)"$'\n'
    printf '%s\tshown\t%s\t%s\t%s\n' "$c" "$rc" "$fix" "$secs" >> "$OUTCOMES"
    JUNIT_CASES+="    <testcase name=\"$c\" classname=\"verify\" file=\"verify\"><system-out>shown, not blocking: $(printf '%s' "$fix" | xml_escape)</system-out></testcase>"$'\n'
  else
    outcome=fail
    [ "$rc" = "124" ] && outcome=timeout
    printf '%s\t%s\t%s\t%s\t%s\n' "$c" "$outcome" "$rc" "$LOG_FILE" "$secs" >> "$OUTCOMES"
    JUNIT_CASES+="    <testcase name=\"$c\" classname=\"verify\" file=\"verify\"><failure message=\"$outcome rc=$rc\" /></testcase>"$'\n'
    FAIL=$((FAIL + 1))
    FAIL_NAMES+=("$c")
    if [ "$rc" = "124" ]; then
      FAIL_REPORT+=$'\n--- '"$c"' (TIMED OUT after '"${TIMEOUT}"'s) ---'$'\n'
    else
      FAIL_REPORT+=$'\n--- '"$c"' (rc='"$rc"') ---'$'\n'
    fi
    if [ -f "$LOG_FILE" ]; then
      FAIL_REPORT+="$(tail -30 "$LOG_FILE")"
      FAIL_REPORT+=$'\n'
    fi
  fi
done

SLOWEST=$(tail -n +2 "$OUTCOMES" | awk -F'\t' '$5 != "" { print $5 "\t" $1 }' | sort -rn | head -5 |
  awk -F'\t' '{ printf "%s%s %ss", (NR > 1 ? ", " : ""), $2, $1 }')
[ -z "$SLOWEST" ] || echo "[verify-parallel] slowest checks (wall seconds, see outcomes.tsv): $SLOWEST" >&2

if [ -n "$SKIP_REPORT" ]; then
  {
    echo "[verify-parallel] $SKIP check(s) self-skipped (recorded as skip, not pass):"
    printf '%s' "$SKIP_REPORT"
  } >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### bun run verify: $SKIP check(s) skipped (not passed)"
      echo
      printf '%s' "$SKIP_REPORT" | sed 's/^  /- /'
    } >> "$GITHUB_STEP_SUMMARY"
  fi
fi

print_shown() {
  [ "$SHOWN" -gt 0 ] || return 0
  echo ""
  echo "[verify-parallel] $SHOWN check(s) found something to fix that does not block this change. Fix:"
  printf '%s' "$SHOWN_LIST"
}
if [ "$SHOWN" -gt 0 ]; then
  printf '%s' "$SHOWN_REPORT" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### bun run verify: $SHOWN check(s) shown (not blocking)"
      echo
      printf '%s' "$SHOWN_LIST" | sed 's/^  /- /'
    } >> "$GITHUB_STEP_SUMMARY"
  fi
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    echo "::warning title=verify: $SHOWN check(s) shown, not blocking::$(printf '%s' "$SHOWN_LIST" | sed -e 's/^  //' -e 's/%/%25/g' | awk '{ printf "%s%s", (NR > 1 ? "%0A" : ""), $0 }')"
  fi
fi

receipt_begin primary all "" "" "" verify
if [ -n "$RECEIPT_ID" ]; then
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo "<testsuites name=\"verify\" tests=\"${#ALL_CHECKS[@]}\" failures=\"$FAIL\" skipped=\"$SKIP\">"
    echo "  <testsuite name=\"verify\" file=\"verify\" tests=\"${#ALL_CHECKS[@]}\" failures=\"$FAIL\" skipped=\"$SKIP\">"
    printf '%s' "$JUNIT_CASES"
    echo "  </testsuite>"
    echo "</testsuites>"
  } > "$TEST_RECEIPT_DIR/$RECEIPT_ID.junit.xml"
  receipt_end "$([ "$FAIL" -eq 0 ] && echo 0 || echo 1)"
fi

if [ "$FAIL" -gt 0 ]; then
  KEEP_LOGS=1
  {
    echo ""
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "❌ verify failed: $FAIL/${#ALL_CHECKS[@]} checks did not pass"
    echo "Failed: ${FAIL_NAMES[*]}"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    printf '%s' "$FAIL_REPORT"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "Generated artifact, golden or manifest drift? Run: bun run regen:all (offline, keyless; prints what changed)."
    print_shown
    echo "[verify-parallel] elapsed=${ELAPSED}s | pass=$PASS fail=$FAIL skip=$SKIP shown=$SHOWN"
    echo "[verify-parallel] per-check logs kept in $LOG_DIR (outcomes.tsv lists every check)"
  } >&2
  exit 1
fi

print_shown >&2
if [ "$SHOWN" -gt 0 ]; then verdict="nothing blocks, $SHOWN to fix"; else verdict="all checks green"; fi
echo "[verify-parallel] elapsed=${ELAPSED}s | pass=$PASS fail=0 skip=$SKIP shown=$SHOWN | $verdict" >&2
exit 0
