#!/usr/bin/env bash
# C1 execution map. Prepared only: invoke only after the addon-ready execution
# signal. It never edits repository or generated brain config files.
set -uo pipefail
ROOT=${1:?usage: c1-stop-map.sh <clean-repo-root> <built-addon-path> [run-root]}
ADDON=${2:?usage: c1-stop-map.sh <clean-repo-root> <built-addon-path> [run-root]}
RUN_ROOT=${3:-/var/tmp/c1/runs/$(date -u +%Y%m%dT%H%M%SZ)}
SCRIPT_DIR=/var/tmp/c1
mkdir -p "$RUN_ROOT"/{inputs,raw,normalized,homes}
fail(){ printf 'C1 STOP: %s\n' "$*" >&2; exit 2; }
[[ -d "$ROOT/.git" || -f "$ROOT/.git" ]] || fail "repo root is not a worktree: $ROOT"
[[ -f "$ADDON" ]] || fail "new addon path is missing: $ADDON"
for helper in embedding-stub.ts mcp-stdio-c1.ts postcommit-effects-c1.ts normalize-c1-output.ts c1-ownership-map.sh; do [[ -f "$SCRIPT_DIR/$helper" ]] || fail "required scratch helper missing: $helper"; done
git -C "$ROOT" diff --quiet || fail 'worktree is not clean; execution requires resolved stack top'
git -C "$ROOT" diff --cached --quiet || fail 'index is not clean; execution requires resolved stack top'
git -C "$ROOT" diff --diff-filter=U --quiet || fail 'unmerged index entries remain'
"$SCRIPT_DIR/c1-ownership-map.sh" "$ROOT" "$RUN_ROOT/ownership"

cleanup(){ [[ -n ${stub_pid:-} ]] && kill "$stub_pid" 2>/dev/null || true; }
trap cleanup EXIT
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
export C1_EMBED_PORT=$((18000 + RANDOM % 1000)) C1_EMBED_DIMS=1536
bun "$SCRIPT_DIR/embedding-stub.ts" >"$RUN_ROOT/embedding-stub.log" 2>&1 & stub_pid=$!
for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:${C1_EMBED_PORT}/health" >"$RUN_ROOT/embedding-health.json" && break; sleep 0.1; done
[[ -s "$RUN_ROOT/embedding-health.json" ]] || { tail -80 "$RUN_ROOT/embedding-stub.log" >&2; fail 'deterministic embedding server did not become ready'; }
C1_EMBED_BASE_URL="http://127.0.0.1:${C1_EMBED_PORT}/v1"

cat >"$RUN_ROOT/inputs/rivers.md" <<'EOF'
---
title: Rivers
type: note
---
Rivers carry water and silt to the sea. The delta grows where the river slows.
EOF
mkdir -p "$RUN_ROOT/inputs/pages/notes"
cp "$RUN_ROOT/inputs/rivers.md" "$RUN_ROOT/inputs/pages/notes/rivers.md"
cat >"$RUN_ROOT/inputs/pages/notes/mountains.md" <<'EOF'
---
title: Mountains
type: note
---
Mountains rise where plates meet. Snow feeds rivers below.
EOF
cat >"$RUN_ROOT/inputs/pages/notes/kitchens.md" <<'EOF'
---
title: Kitchens
type: note
---
A kitchen needs a stove, a sink and a sharp knife.
EOF

# Explicit env allowlist: no inherited provider credentials, provider endpoints,
# database URLs, brain paths or arbitrary gbrain switches reach any child.
cli_env(){
  local home=$1; shift
  env -i PATH="$PATH" HOME="$home" TMPDIR=/var/tmp TZ=UTC \
    GBRAIN_HOME='' GBRAIN_RUST_ENGINE_ADDON="$ADDON" GBRAIN_SELF_UPGRADE_MODE=off \
    GBRAIN_SKIP_STARTUP_HOOKS=1 GBRAIN_SWEEP=0 GBRAIN_NO_ONBOARD_NUDGE=1 \
    GBRAIN_INIT_SKIP_EMBED_CHECK=1 GBRAIN_SURFACE=full C1_EMBED_DIMS=1536 \
    OPENAI_API_KEY=c1-deterministic-local-only OPENAI_BASE_URL="$C1_EMBED_BASE_URL" "$@"
}
# Every actual CLI verb gets a separate child and durable exit-code envelope.
# No set -e: Rust refusals cannot prevent later evidence collection.
json_envelope(){
  # argv are passed as values rather than interpolated, preserving spaces and raw
  # refusal output paths without pretending a shell-escaped string is JSON.
  python3 -c 'import json,sys; print(json.dumps(dict(zip(sys.argv[1::2], sys.argv[2::2])), sort_keys=True))' "$@"
}
run_cli(){
  local engine=$1 label=$2; shift 2
  local home="$RUN_ROOT/homes/$engine" base="$RUN_ROOT/raw/$engine-cli-$label"
  mkdir -p "$home"
  set +e
  cli_env "$home" bun --no-env-file run "$ROOT/src/cli.ts" "$@" >"$base.stdout" 2>"$base.stderr"
  local code=$?
  set -e 2>/dev/null || true
  json_envelope engine "$engine" transport actual-cli-process verb "$label" argv "$(printf '%q ' "$@")" exit_code "$code" stdout "$base.stdout" stderr "$base.stderr" >"$base.envelope.json"
  return 0
}
run_mcp(){
  local engine=$1 home="$RUN_ROOT/homes/$1" out="$RUN_ROOT/raw/$1-mcp-stdio.json" err="$RUN_ROOT/raw/$1-mcp-launch.stderr"
  set +e
  cli_env "$home" C1_EMBED_BASE_URL="$C1_EMBED_BASE_URL" C1_MCP_TIMEOUT_MS=30000 bun "$SCRIPT_DIR/mcp-stdio-c1.ts" "$ROOT" "$home" "$out" >"$RUN_ROOT/raw/$engine-mcp-launch.stdout" 2>"$err"
  local code=$?
  set -e 2>/dev/null || true
  json_envelope engine "$engine" transport actual-mcp-stdio exit_code "$code" result "$out" launch_stderr "$err" >"$RUN_ROOT/raw/$engine-mcp-launch.envelope.json"
}
run_effect_probe(){
  local engine=$1 home="$RUN_ROOT/homes/$1" out="$RUN_ROOT/raw/$1-postcommit-effects.json"
  set +e
  cli_env "$home" C1_EMBED_BASE_URL="$C1_EMBED_BASE_URL" bun "$SCRIPT_DIR/postcommit-effects-c1.ts" "$ROOT" "$home" "$engine" "$RUN_ROOT/raw/$engine-mcp-stdio.json" "$out" >"$RUN_ROOT/raw/$engine-effects.stdout" 2>"$RUN_ROOT/raw/$engine-effects.stderr"
  local code=$?
  set -e 2>/dev/null || true
  json_envelope engine "$engine" probe postcommit-effects exit_code "$code" result "$out" >"$RUN_ROOT/raw/$engine-effects.envelope.json"
}

for engine in pglite rust; do
  # Parent requirement: normal --rust. PGLite is explicitly database-only.
  if [[ "$engine" == rust ]]; then run_cli rust init init --rust --non-interactive --json --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --skip-embed-check
  else run_cli pglite init init --pglite --db-only --non-interactive --json --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --skip-embed-check; fi
  run_cli "$engine" import import "$RUN_ROOT/inputs/pages" --fresh --allow-noncanonical-root --json
  run_cli "$engine" embed embed --stale --yes --json
  run_cli "$engine" search search 'rivers sea' --json
  run_cli "$engine" query query 'where do rivers meet the sea' --json
  run_cli "$engine" get get notes/rivers --json
  run_cli "$engine" remember remember 'Alice Example prefers green tea' --entity people/alice-example --provenance 'C1 deterministic CLI' --content-origin inferred --json
  run_cli "$engine" recall recall --entity people/alice-example --json
  run_mcp "$engine"
  run_effect_probe "$engine"
done
bun "$SCRIPT_DIR/normalize-c1-output.ts" "$RUN_ROOT"
printf 'C1 completed. Evidence: %s\n' "$RUN_ROOT"
