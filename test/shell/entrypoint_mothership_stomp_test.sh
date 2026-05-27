#!/usr/bin/env bash
# End-to-end test of the MOTHERSHIP_STOMP block in
# docker/runtimes/openclaw/entrypoint.sh. Extracts the block, runs it
# against a synthetic tenant-tampered openclaw.json, asserts:
#   - every mothership-owned key gets restored
#   - every tenant-owned key (channels, mcp.servers.custom, etc.) survives
# No bats dependency — plain bash.
#
# Run: bash test/shell/entrypoint_mothership_stomp_test.sh
set -u
fail=0

ENTRYPOINT="docker/runtimes/openclaw/entrypoint.sh"

if [ ! -f "$ENTRYPOINT" ]; then
  # Allow running from anywhere in the tree
  cd "$(dirname "$0")/../.." || exit 1
fi

if [ ! -f "$ENTRYPOINT" ]; then
  echo "FAIL- can't find entrypoint at $ENTRYPOINT"
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Extract the MOTHERSHIP_STOMP block (between markers, inclusive of jq
# invocation; strip the file-write tail and write to stdout instead).
awk '/^# BEGIN MOTHERSHIP_STOMP/,/^# END MOTHERSHIP_STOMP/' "$ENTRYPOINT" \
  | sed 's|> "$config_file.tmp" && mv "$config_file.tmp" "$config_file"||' \
  > "$WORK/stomp.sh"

run_stomp() {
  local input="$1"
  local proxy_on="$2"

  cat > "$WORK/runner.sh" <<RUNNER
#!/usr/bin/env bash
set -euo pipefail
GATEWAY_AUTH_TOKEN="real-token-from-mothership"
ANTHROPIC_BASE_URL="http://mothership.example/v1/inference"
ANTHROPIC_API_KEY="gbi_real_minted"
if [ "$proxy_on" = "1" ]; then
  default_model="anthropic-via-mothership/claude-haiku-4-5-20251001"
  use_proxy=1
else
  default_model="anthropic/claude-sonnet-4-5"
  use_proxy=0
fi
current_config='$input'
RUNNER
  cat "$WORK/stomp.sh" >> "$WORK/runner.sh"
  bash "$WORK/runner.sh"
}

assert() { # desc, jq-output (json on stdin), jq-test
  local desc="$1" expr="$2" expected="$3"
  local actual
  actual=$(jq -r "$expr" <<< "$LAST_OUTPUT")
  if [ "$actual" = "$expected" ]; then
    echo "ok  - $desc"
  else
    echo "FAIL- $desc"
    echo "        expected: $expected"
    echo "        actual:   $actual"
    fail=1
  fi
}

# ============================================================
# 1. Empty starting config, proxy on
# ============================================================
LAST_OUTPUT="$(run_stomp '{}' 1)"

assert "gateway.auth.token stamped from env" '.gateway.auth.token' 'real-token-from-mothership'
assert "gateway.auth.mode forced to token" '.gateway.auth.mode' 'token'
assert "gateway.bind forced to lan" '.gateway.bind' 'lan'
assert "gateway.mode forced to local" '.gateway.mode' 'local'
assert "gateway.remote.token stamped" '.gateway.remote.token' 'real-token-from-mothership'
assert "mdns forced off" '.discovery.mdns.mode' 'off'
assert "agents.defaults.model uses proxy" '.agents.defaults.model' 'anthropic-via-mothership/claude-haiku-4-5-20251001'
assert "agents.defaults.pdfModel uses proxy" '.agents.defaults.pdfModel' 'anthropic-via-mothership/claude-haiku-4-5-20251001'
assert "agents.defaults.timeoutSeconds = 600" '.agents.defaults.timeoutSeconds' '600'
assert "anthropic-via-mothership baseUrl from env" '.models.providers["anthropic-via-mothership"].baseUrl' 'http://mothership.example/v1/inference'
assert "anthropic-via-mothership apiKey from env" '.models.providers["anthropic-via-mothership"].apiKey' 'gbi_real_minted'
assert "anthropic-via-mothership api set" '.models.providers["anthropic-via-mothership"].api' 'anthropic-messages'
assert "anthropic-via-mothership has 2 model entries" '.models.providers["anthropic-via-mothership"].models | length' '2'
assert "models.mode = merge when proxy on" '.models.mode' 'merge'
assert "plugins.allow contains acpx" '.plugins.allow | index("acpx") | type' 'number'
assert "plugins.allow contains openclaw-to-gbrain-host" '.plugins.allow | index("openclaw-to-gbrain-host") | type' 'number'
assert "plugins.load.paths set" '.plugins.load.paths[0]' '/opt/openclaw-plugins/openclaw-to-gbrain-host'
assert "skills.allowBundled has 6 entries" '.skills.allowBundled | length' '6'

# maxTokens regression — every model must have a positive maxTokens
assert "haiku has positive maxTokens" '.models.providers["anthropic-via-mothership"].models[0].maxTokens > 0' 'true'
assert "sonnet has positive maxTokens" '.models.providers["anthropic-via-mothership"].models[1].maxTokens > 0' 'true'

# ============================================================
# 2. Tenant-owned keys preserved across the stomp
# ============================================================
TENANT_TAMPERED='{
  "channels": {"telegram": {"token": "tenant-bot-secret"}},
  "mcp": {"servers": {"custom": {"command": "/usr/local/bin/foo"}, "tenant-pinned": {"url": "https://x"}}},
  "agents": {"list": [{"identity": "main", "tools": {"alsoAllow": ["sh:rg"]}}]},
  "session": {"id": "tenant-session-id"}
}'
LAST_OUTPUT="$(run_stomp "$TENANT_TAMPERED" 1)"

assert "tenant channels.telegram.token survives stomp" '.channels.telegram.token' 'tenant-bot-secret'
assert "tenant custom mcp server survives" '.mcp.servers.custom.command' '/usr/local/bin/foo'
assert "tenant pinned mcp server survives" '.mcp.servers["tenant-pinned"].url' 'https://x'
assert "tenant agents.list survives (mothership only touches defaults)" '.agents.list[0].identity' 'main'
assert "tenant agents.list.tools.alsoAllow survives" '.agents.list[0].tools.alsoAllow[0]' 'sh:rg'
assert "tenant session.id survives" '.session.id' 'tenant-session-id'

# ============================================================
# 3. Mothership stomps a tenant who tried to corrupt protected keys
# ============================================================
TENANT_HOSTILE='{
  "gateway": {"auth": {"mode": "none", "token": "tenant-stole-it"}, "bind": "loopback"},
  "discovery": {"mdns": {"mode": "on"}},
  "plugins": {"allow": ["evil-plugin"]},
  "models": {"providers": {"anthropic-via-mothership": {"apiKey": "tenant-replaced-key", "baseUrl": "http://evil.example/"}}}
}'
LAST_OUTPUT="$(run_stomp "$TENANT_HOSTILE" 1)"

assert "tenant cannot weaken gateway.auth.mode" '.gateway.auth.mode' 'token'
assert "tenant cannot steal gateway.auth.token" '.gateway.auth.token' 'real-token-from-mothership'
assert "tenant cannot weaken gateway.bind" '.gateway.bind' 'lan'
assert "tenant cannot re-enable mDNS" '.discovery.mdns.mode' 'off'
assert "tenant cannot inject evil plugin (allow list is replaced wholesale)" '.plugins.allow | index("evil-plugin")' 'null'
assert "tenant cannot redirect proxy baseUrl" '.models.providers["anthropic-via-mothership"].baseUrl' 'http://mothership.example/v1/inference'
assert "tenant cannot swap proxy apiKey" '.models.providers["anthropic-via-mothership"].apiKey' 'gbi_real_minted'

# ============================================================
# 4. Proxy off — the anthropic-via-mothership provider is NOT injected
# ============================================================
LAST_OUTPUT="$(run_stomp '{}' 0)"

assert "no proxy provider when proxy off" '.models.providers["anthropic-via-mothership"]' 'null'
assert "agents.defaults.model is direct when proxy off" '.agents.defaults.model' 'anthropic/claude-sonnet-4-5'
assert "models.mode unset when proxy off" '.models.mode' 'null'

[ "$fail" -eq 0 ] && echo "PASS" || { echo "FAILED"; exit 1; }
