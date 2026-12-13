#!/usr/bin/env bash
set -euo pipefail
BASE=$(cd "$(dirname "$0")" && pwd)
ROOT="$BASE/source"
ADDON=/code/c1-stacktop-probe/rust/target/addon/gbrain_engine.linux-x64-glibc.node
PATH=/home/ubuntu/.bun/bin:/usr/local/bin:/usr/bin:/bin
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')
BASE_URL="http://127.0.0.1:$PORT/v1"
env -i PATH="$PATH" HOME="$BASE/homes/stub" C1_EMBED_PORT="$PORT" C1_EMBED_DIMS=1536 bun --no-env-file /var/tmp/c1/embedding-stub.ts >"$BASE/raw/stub.log" 2>&1 &
stub_pid=$!
trap 'kill "$stub_pid" 2>/dev/null || true; wait "$stub_pid" 2>/dev/null || true' EXIT
for attempt in {1..100}; do
 if curl -fsS "http://127.0.0.1:$PORT/health" >"$BASE/raw/stub-health.json" 2>"$BASE/raw/stub-health.stderr"; then break; fi
 if ! kill -0 "$stub_pid" 2>/dev/null; then cat "$BASE/raw/stub.log"; exit 1; fi
 if [[ "$attempt" == 100 ]]; then echo 'stub startup timeout'; exit 1; fi
 sleep 0.1
done
cli_env(){
 local home=$1; shift
 env -i PATH="$PATH" HOME="$home" TMPDIR=/var/tmp TZ=UTC \
 GBRAIN_HOME='' GBRAIN_RUST_ENGINE_ADDON="$ADDON" GBRAIN_SELF_UPGRADE_MODE=off \
 GBRAIN_SKIP_STARTUP_HOOKS=1 GBRAIN_SWEEP=0 GBRAIN_NO_ONBOARD_NUDGE=1 \
 GBRAIN_INIT_SKIP_EMBED_CHECK=1 GBRAIN_SURFACE=full C1_EMBED_DIMS=1536 \
 OPENAI_API_KEY=c1-deterministic-local-only OPENAI_BASE_URL="$BASE_URL" "$@"
}
run(){
 local label=$1; shift
 local rc=0
 if [[ -f "$BASE/raw/$ENGINE-$REP-$label.exit" ]]; then
  rc=$(cat "$BASE/raw/$ENGINE-$REP-$label.exit")
  if [[ "$rc" == 0 || "$label" == embed ]]; then return 0; fi
 fi
 cli_env "$HOME_RUN" "$@" >"$BASE/raw/$ENGINE-$REP-$label.stdout" 2>"$BASE/raw/$ENGINE-$REP-$label.stderr" || rc=$?
 printf '%s\n' "$rc" >"$BASE/raw/$ENGINE-$REP-$label.exit"
 if [[ "$rc" != 0 ]]; then echo "$ENGINE/$REP/$label failed: $rc"; tail -20 "$BASE/raw/$ENGINE-$REP-$label.stderr"; return "$rc"; fi
}
for REP in 1 2; do
 for ENGINE in pglite rust; do
  HOME_RUN="$BASE/homes/$ENGINE-$REP"
  mkdir -p "$HOME_RUN"
  cd "$HOME_RUN"
  if [[ "$ENGINE" == rust ]]; then
   run init bun --no-env-file run "$ROOT/src/cli.ts" init --rust --non-interactive --json --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --skip-embed-check
  else
   run init bun --no-env-file run "$ROOT/src/cli.ts" init --pglite --db-only --non-interactive --json --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --skip-embed-check
  fi
  run import bun --no-env-file run "$ROOT/src/cli.ts" import "$BASE/inputs/pages" --fresh --allow-noncanonical-root --json
  run embed bun --no-env-file run "$ROOT/src/cli.ts" embed --stale --yes --json || true
  run mcp bun --no-env-file "$BASE/mcp-get.ts" "$ROOT" "$HOME_RUN" "$BASE/raw/$ENGINE-$REP-mcp.json"
  echo "$ENGINE/$REP: fresh init/import and two MCP gets complete; embed exit=$(cat "$BASE/raw/$ENGINE-$REP-embed.exit")"
 done
done
