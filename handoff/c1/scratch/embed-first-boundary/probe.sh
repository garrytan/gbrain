#!/usr/bin/env bash
set -uo pipefail
ROOT=/code/garrytan/gbrain
RUN=/var/tmp/c1/embed-first-boundary
BUN=/home/ubuntu/.bun/bin/bun
ADDON=$ROOT/rust/target/addon/gbrain_engine.linux-x64-glibc.node
HOME_ROOT=$RUN/fresh-rust-home
mkdir -p "$HOME_ROOT" "$RUN/inputs/pages/notes"
[[ ! -e "$HOME_ROOT/.gbrain/config.json" ]] || { echo 'refusing reused initialized home' >&2; exit 2; }
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
/usr/bin/env -i PATH=/home/ubuntu/.bun/bin:/usr/bin:/bin HOME="$HOME_ROOT" C1_EMBED_PORT="$PORT" C1_EMBED_DIMS=1536 "$BUN" --no-env-file /var/tmp/c1/embedding-stub.ts >"$RUN/stub.stdout" 2>"$RUN/stub.stderr" &
STUB_PID=$!
trap 'kill "$STUB_PID" 2>/dev/null || true; wait "$STUB_PID" 2>/dev/null || true' EXIT
timeout 10 bash -c 'until curl --silent --fail "http://127.0.0.1:'"$PORT"'/health"; do sleep 0.1; done' >"$RUN/stub-health.json" || exit 2
cat >"$RUN/inputs/pages/notes/rivers.md" <<'EOF'
---
title: Rivers
type: note
---
Rivers carry water and silt to the sea. The delta grows where the river slows.
EOF
cat >"$RUN/inputs/pages/notes/mountains.md" <<'EOF'
---
title: Mountains
type: note
---
Mountains rise where plates meet. Snow feeds rivers below.
EOF
cat >"$RUN/inputs/pages/notes/kitchens.md" <<'EOF'
---
title: Kitchens
type: note
---
A kitchen needs a stove, a sink and a sharp knife.
EOF
run_cli() {
 local phase=$1; shift
 /usr/bin/env -i PATH=/home/ubuntu/.bun/bin:/usr/bin:/bin HOME="$HOME_ROOT" TMPDIR=/var/tmp TZ=UTC \
  GBRAIN_HOME='' GBRAIN_RUST_ENGINE_ADDON="$ADDON" GBRAIN_SELF_UPGRADE_MODE=off \
  GBRAIN_SKIP_STARTUP_HOOKS=1 GBRAIN_SWEEP=0 GBRAIN_NO_ONBOARD_NUDGE=1 \
  GBRAIN_INIT_SKIP_EMBED_CHECK=1 GBRAIN_SURFACE=full C1_EMBED_DIMS=1536 \
  OPENAI_API_KEY=c1-deterministic-local-only OPENAI_BASE_URL="http://127.0.0.1:$PORT/v1" \
  C1_TRACE_PHASE="$phase" "$BUN" run --no-env-file --preload="$RUN/trace-raw.ts" "$ROOT/src/cli.ts" "$@" >"$RUN/$phase.stdout" 2>"$RUN/$phase.stderr"
 local code=$?
 printf '%s\n' "$code" >"$RUN/$phase.exit"
 printf '%s exit=%s\n' "$phase" "$code"
}
cd "$RUN"
run_cli init init --rust --non-interactive --json --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --skip-embed-check
[[ $(cat "$RUN/init.exit") == 0 ]] || exit 2
run_cli import import "$RUN/inputs/pages" --fresh --allow-noncanonical-root --json
run_cli embed embed --stale --yes --json
