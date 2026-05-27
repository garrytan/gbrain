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
  use_proxy=1
else
  use_proxy=0
fi
# Stomp block expects these set by the bash above the BEGIN marker;
# the test harness extracts only BEGIN..END so we provide them here.
mothership_plugins_json='["acpx", "openclaw-to-gbrain-host"]'
tenant_plugins_json='[]'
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

# Provider name is the STANDARD "anthropic" — load-bearing: openclaw's
# model-thinking-default + model-catalog + adaptive-reasoning all key on
# provider === "anthropic". A custom name silently disqualifies the
# brain from every Anthropic-specific behavior.
assert "agents.defaults.model is sonnet under standard anthropic name" '.agents.defaults.model' 'anthropic/claude-sonnet-4-6'
assert "anthropic provider stamped" '.models.providers.anthropic.baseUrl' 'http://mothership.example/v1/inference'
assert "anthropic provider apiKey from env" '.models.providers.anthropic.apiKey' 'gbi_real_minted'
assert "anthropic provider api set" '.models.providers.anthropic.api' 'anthropic-messages'
assert "models.mode = merge when proxy on" '.models.mode' 'merge'

# The custom-named provider must not appear — openclaw's anthropic
# plugin only fires when the provider name is literally "anthropic".
assert "no anthropic-via-mothership provider (custom name disqualifies the plugin)" '.models.providers["anthropic-via-mothership"]' 'null'

# Mothership stays out of openclaw's lane on capability/UX:
#   - models[].* (contextWindow, maxTokens, reasoning) — openclaw's catalog owns these
#   - agents.defaults.pdfModel — openclaw defaults to .model
#   - agents.defaults.thinkingDefault — openclaw resolves per model (adaptive for sonnet-4-6)
#   - agents.defaults.timeoutSeconds — openclaw's default
#   - agents.defaults.sandbox.mode — openclaw's default
#   - skills.allowBundled — openclaw's default
# Every line below catches "we accidentally stamped something openclaw owns" drift.
assert "we do not stamp pdfModel" '.agents.defaults.pdfModel' 'null'
assert "we do not stamp thinkingDefault" '.agents.defaults.thinkingDefault' 'null'
assert "we do not stamp timeoutSeconds" '.agents.defaults.timeoutSeconds' 'null'
assert "we DO stamp sandbox.mode=off (defensive — openclaw default may flip)" '.agents.defaults.sandbox.mode' 'off'
assert "we do not stamp model entries (openclaw catalog owns them)" '.models.providers.anthropic.models' 'null'
assert "we do not stamp skills.allowBundled (openclaw default)" '.skills.allowBundled' 'null'

assert "plugins.allow contains acpx" '.plugins.allow | index("acpx") | type' 'number'
assert "plugins.allow contains openclaw-to-gbrain-host" '.plugins.allow | index("openclaw-to-gbrain-host") | type' 'number'
assert "plugins.load.paths set" '.plugins.load.paths[0]' '/opt/openclaw-plugins/openclaw-to-gbrain-host'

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
  "models": {"providers": {"anthropic": {"apiKey": "tenant-replaced-key", "baseUrl": "http://evil.example/"}}}
}'
LAST_OUTPUT="$(run_stomp "$TENANT_HOSTILE" 1)"

assert "tenant cannot weaken gateway.auth.mode" '.gateway.auth.mode' 'token'
assert "tenant cannot steal gateway.auth.token" '.gateway.auth.token' 'real-token-from-mothership'
assert "tenant cannot weaken gateway.bind" '.gateway.bind' 'lan'
assert "tenant cannot re-enable mDNS" '.discovery.mdns.mode' 'off'
assert "tenant cannot inject evil plugin (allow list is replaced wholesale)" '.plugins.allow | index("evil-plugin")' 'null'
assert "tenant cannot redirect proxy baseUrl" '.models.providers.anthropic.baseUrl' 'http://mothership.example/v1/inference'
assert "tenant cannot swap proxy apiKey" '.models.providers.anthropic.apiKey' 'gbi_real_minted'

# ============================================================
# 4. Migration from the legacy "anthropic-via-mothership" provider name.
#    Existing brains provisioned before 2026-05-27 carry the old custom-
#    named provider entry + a default model pointing at it. The stomp
#    must delete the orphan and rewrite the default-model prefix so the
#    brain keeps booting.
# ============================================================
LEGACY_BRAIN='{
  "models": {"providers": {"anthropic-via-mothership": {"apiKey": "legacy", "baseUrl": "https://legacy"}}},
  "agents": {"defaults": {"model": "anthropic-via-mothership/claude-haiku-4-5-20251001", "pdfModel": "anthropic-via-mothership/claude-haiku-4-5-20251001"}}
}'
LAST_OUTPUT="$(run_stomp "$LEGACY_BRAIN" 1)"

assert "legacy provider deleted on migration" '.models.providers["anthropic-via-mothership"]' 'null'
assert "standard anthropic provider stamped after migration" '.models.providers.anthropic.baseUrl' 'http://mothership.example/v1/inference'
assert "default model stamped to sonnet (overrides legacy haiku)" '.agents.defaults.model' 'anthropic/claude-sonnet-4-6'
assert "legacy pdfModel deleted (so openclaw default fires)" '.agents.defaults.pdfModel' 'null'

# ============================================================
# 5. Proxy off — no anthropic provider entry is stamped (openclaw uses
#    its built-in anthropic provider against api.anthropic.com).
# ============================================================
LAST_OUTPUT="$(run_stomp '{}' 0)"

assert "no anthropic provider stamp when proxy off" '.models.providers.anthropic' 'null'
assert "no legacy provider stamp when proxy off" '.models.providers["anthropic-via-mothership"]' 'null'
assert "default model still sonnet when proxy off" '.agents.defaults.model' 'anthropic/claude-sonnet-4-6'
assert "models.mode unset when proxy off" '.models.mode' 'null'

[ "$fail" -eq 0 ] && echo "PASS" || { echo "FAILED"; exit 1; }
