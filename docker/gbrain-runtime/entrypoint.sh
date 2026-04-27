#!/usr/bin/env bash
# Tenant container entrypoint. Idempotent: running an already-initialized
# brain container must be a no-op.
set -euo pipefail

command -v openclaw >/dev/null || { echo "[entrypoint] FATAL: openclaw missing from image" >&2; exit 1; }
command -v gbrain >/dev/null || { echo "[entrypoint] FATAL: gbrain missing from image" >&2; exit 1; }

mkdir -p "$HOME/.gbrain"

# Tenant-owned supervisord config directory. Hosted-mode recipes (at
# /opt/gbrain-recipes/*.md) instruct the in-container agent to write
# .conf files here for things like scheduled email ingestion. Base
# supervisord.conf has an [include] directive pointing at this dir.
mkdir -p "$HOME/supervisord.d"

if [ ! -e "$HOME/.gbrain/brain.pglite" ]; then
  echo "[entrypoint] initializing brain (pglite) at $HOME/.gbrain/brain.pglite"
  gbrain init --pglite
else
  echo "[entrypoint] brain already initialized"
fi

auth_file="$HOME/.openclaw/agents/main/agent/auth-profiles.json"

if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  mkdir -p "$(dirname "$auth_file")"
  existing_key=""
  if [ -f "$auth_file" ]; then
    existing_key=$(jq -r '.profiles["anthropic:default"].key // ""' "$auth_file" 2>/dev/null || echo "")
  fi

  if [ "$existing_key" != "$ANTHROPIC_API_KEY" ]; then
    echo "[entrypoint] writing openclaw anthropic auth profile"
    jq -n --arg k "$ANTHROPIC_API_KEY" \
      '{version: 1, profiles: {"anthropic:default": {type: "api_key", provider: "anthropic", key: $k}}}' \
      > "$auth_file"
    chmod 600 "$auth_file"
  fi
else
  echo "[entrypoint] WARNING: ANTHROPIC_API_KEY not set — chat will fail until it is provided" >&2
fi

openclaw config set agents.defaults.model anthropic/claude-sonnet-4-5 \
  || echo "[entrypoint] WARNING: openclaw config set agents.defaults.model failed" >&2
openclaw config set gateway.mode local \
  || echo "[entrypoint] WARNING: openclaw config set gateway.mode failed" >&2

# Disable mDNS broadcasting. Inside a Docker container the multicast
# stack is restricted, and the gateway's bonjour watchdog has been
# observed to crash the gateway in a tight loop ("service stuck in
# announcing/probing" → exit 1 → supervisord respawn → ~30s cold
# start). Hosted brains have no need to advertise themselves on a LAN
# in any case.
openclaw config set discovery.mdns.mode off \
  || echo "[entrypoint] WARNING: openclaw config set discovery.mdns.mode failed" >&2

# Trim the plugin set to just the agent runtime. The default load
# pulls browser / device-pair / phone-control / talk-voice — none of
# which are used by hosted chat. Skipping them shrinks cold-start
# from ~30s to ~5s and removes a chunk of the gateway's crash surface.
# Add plugins back to the allowlist when a feature actually needs one.
openclaw config set plugins.allow '["acpx"]' --strict-json \
  || echo "[entrypoint] WARNING: openclaw config set plugins.allow failed" >&2

openclaw mcp set gbrain '{"command":"gbrain","args":["serve"]}' \
  || echo "[entrypoint] WARNING: openclaw mcp set gbrain failed" >&2

# Workspace bootstrap. Don't hand-author AGENTS.md — gbrain's own `setup`
# skill knows the canonical shape (RESOLVER.md pointer, brain-first protocol,
# always-on signal-detector + brain-ops). Fire it once in the background
# after the gateway warms up. Marker = AGENTS.md existing. Zero-op on
# restart. Only runs if the Anthropic key is wired up (otherwise the agent
# call would fail anyway).
if [ ! -f "$HOME/AGENTS.md" ] && [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  (
    # Wait for the supervisord-managed gateway to report OK (usually ~3-5s)
    for _ in $(seq 1 30); do
      openclaw gateway health 2>/dev/null | grep -q "OK" && break
      sleep 2
    done

    prompt="Bootstrap this workspace. The brain is already initialized (pglite at \$HOME/.gbrain/brain.pglite). Run the gbrain setup skill's AGENTS.md injection step ONLY — skip install, skip brain init, skip first import. The AGENTS.md you write MUST include: (1) a pointer to /opt/gbrain/skills/RESOLVER.md with instructions to consult it on every inbound, (2) the brain-first lookup protocol from skills/brain-ops, (3) the always-on signal-detector + brain-ops skills, (4) an additional section listing hosted-mode recipes from /opt/gbrain-recipes/ (read each file's YAML frontmatter for id and description), with instructions to read and follow any recipe whose triggers match the user's message. Write the file to \$HOME/AGENTS.md. Confirm with a one-line summary."

    openclaw agent --agent main --thinking minimal --timeout 300 -m "$prompt" \
      > /data/bootstrap-agents-md.log 2>&1

    if [ -f "$HOME/AGENTS.md" ]; then
      echo "[bootstrap] AGENTS.md written ($(wc -l < "$HOME/AGENTS.md") lines)" >> /data/bootstrap-agents-md.log
    else
      echo "[bootstrap] FAILED — AGENTS.md not present after setup run" >> /data/bootstrap-agents-md.log
    fi
  ) &
  echo "[entrypoint] spawned background AGENTS.md bootstrap (pid=$!) — logs at /data/bootstrap-agents-md.log"
fi

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/services.conf
