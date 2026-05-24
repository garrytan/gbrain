#!/usr/bin/env bash
# Unit test for the conditional `openclaw mcp set garryslist` snippet in
# docker/runtimes/openclaw/entrypoint.sh. No bats dependency — plain bash.
#
# Run: bash test/shell/entrypoint_garryslist_test.sh
set -u
fail=0

# Stub `openclaw`: record the invocation instead of running it.
CALLS_FILE="$(mktemp)"
openclaw() { echo "$*" >> "$CALLS_FILE"; }
export -f openclaw 2>/dev/null || true

# The exact snippet from entrypoint.sh (kept in sync with it).
run_snippet() {
  : > "$CALLS_FILE"
  if [ -n "${GARRYSLIST_MCP_URL:-}" ] && [ -n "${GARRYSLIST_MCP_TOKEN:-}" ]; then
    openclaw mcp set garryslist "{\"url\":\"${GARRYSLIST_MCP_URL}\",\"transport\":\"streamable-http\",\"headers\":{\"Authorization\":\"Bearer ${GARRYSLIST_MCP_TOKEN}\"}}" \
      || echo "[entrypoint] WARNING: openclaw mcp set garryslist failed" >&2
  fi
}

assert() { # desc, condition
  if eval "$2"; then echo "ok  - $1"; else echo "FAIL- $1"; fail=1; fi
}

# 1. Both env vars set → emits the mcp set with streamable-http transport.
GARRYSLIST_MCP_URL="https://gl.test/api/mcp" GARRYSLIST_MCP_TOKEN="tok123" run_snippet
assert "registers garryslist when url+token present" \
  'grep -q "mcp set garryslist" "$CALLS_FILE"'
assert "uses streamable-http transport" \
  'grep -q "streamable-http" "$CALLS_FILE"'
assert "includes the bearer token" \
  'grep -q "Bearer tok123" "$CALLS_FILE"'

# 2. No env vars → no call at all (every non-GL brain).
unset GARRYSLIST_MCP_URL GARRYSLIST_MCP_TOKEN
run_snippet
assert "no-op when env absent" '[ ! -s "$CALLS_FILE" ]'

# 3. URL but no token → no call (config-blank guard).
GARRYSLIST_MCP_URL="https://gl.test/api/mcp" run_snippet
assert "no-op when token missing" '[ ! -s "$CALLS_FILE" ]'

rm -f "$CALLS_FILE"
[ "$fail" -eq 0 ] && echo "PASS" || { echo "FAILED"; exit 1; }
