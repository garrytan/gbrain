#!/usr/bin/env bash
# Tenant container entrypoint. Idempotent: running an already-initialized
# brain container must be a no-op.
set -euo pipefail

mkdir -p "$HOME/.gbrain"

if [ ! -f "$HOME/.gbrain/brain.pglite" ]; then
  echo "[entrypoint] initializing brain (pglite) at $HOME/.gbrain/brain.pglite"
  gbrain init --pglite
else
  echo "[entrypoint] brain already initialized"
fi

if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  echo "[entrypoint] seeding openclaw anthropic auth profile"
  mkdir -p "$HOME/.openclaw/agents/main/agent"
  cat > "$HOME/.openclaw/agents/main/agent/auth-profiles.json" <<EOF
{
  "version": 1,
  "profiles": {
    "anthropic:default": {
      "type": "api_key",
      "provider": "anthropic",
      "key": "$ANTHROPIC_API_KEY"
    }
  }
}
EOF
fi

openclaw config set agents.defaults.model anthropic/claude-sonnet-4-5 >/dev/null 2>&1 || true
openclaw mcp set gbrain '{"command":"gbrain","args":["serve"]}' >/dev/null 2>&1 || true

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/services.conf
