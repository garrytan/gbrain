#!/usr/bin/env bash
# Tenant container entrypoint. Idempotent: running an already-initialized
# brain container must be a no-op.
set -euo pipefail

# Two-phase entry: when invoked as root (Fly's default for containers
# without USER), fix ownership on /data and re-exec ourselves as
# `gbrain`. Without this step, anything that runs in the container
# before us (Fly's init or some openclaw-side initialization we
# haven't pinned down — empirically /data/.openclaw lands as
# root-owned on first boot) leaves /data partly root-owned and the
# unprivileged gbrain user can't mkdir under .openclaw, wedging the
# brain into a permission-denied crash loop.
if [ "$(id -u)" = "0" ]; then
  chown -R gbrain:gbrain /data
  exec su -s /bin/bash -p gbrain "$0" "$@"
fi

command -v openclaw >/dev/null || { echo "[entrypoint] FATAL: openclaw missing from image" >&2; exit 1; }
command -v gbrain >/dev/null || { echo "[entrypoint] FATAL: gbrain missing from image" >&2; exit 1; }

# Phase 2 control channel: the gateway requires per-brain auth so the
# mothership can reach it over a non-loopback bind. Mothership stamps
# the token via Brains.provision/1 → adapter env. If we got here
# without it, something upstream is broken — fail loud rather than
# silently regressing to no-auth.
if [ -z "${GATEWAY_AUTH_TOKEN:-}" ]; then
  echo "[entrypoint] FATAL: GATEWAY_AUTH_TOKEN env var is required (Phase 2). Provisioning should pass it via the adapter." >&2
  echo "[entrypoint]        For an existing brain, re-provision via \`mix gbrain.runtime.upgrade BRAIN=<id>\`." >&2
  exit 1
fi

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

# Phase 2 control channel: gateway binds on all interfaces inside the
# container (the host-side port-map / Fly 6PN exposure layer is what
# gates external reachability — see docs/plans/brain-control-channel.md
# transport table) and requires a shared-secret token at WS connect.
# In-container CLI authenticates with the same token via
# gateway.auth.token, so chat (which still goes through `docker exec
# ... openclaw agent ...`) keeps working.
openclaw config set gateway.bind lan \
  || { echo "[entrypoint] FATAL: openclaw config set gateway.bind lan failed" >&2; exit 1; }
openclaw config set gateway.auth.mode token \
  || { echo "[entrypoint] FATAL: openclaw config set gateway.auth.mode token failed" >&2; exit 1; }
openclaw config set gateway.auth.token "$GATEWAY_AUTH_TOKEN" \
  || { echo "[entrypoint] FATAL: openclaw config set gateway.auth.token failed" >&2; exit 1; }

# Local `openclaw gateway health` (and every other CLI invocation
# that connects to the bound gateway) authenticates by reading
# gateway.remote.token from the same openclaw config. Without this
# the plugin's health probe gets `unauthorized: gateway token
# missing` and reports gateway_ok=false on every heartbeat,
# flipping the brain to :degraded on the mothership.
openclaw config set gateway.remote.token "$GATEWAY_AUTH_TOKEN" \
  || { echo "[entrypoint] FATAL: openclaw config set gateway.remote.token failed" >&2; exit 1; }

# Disable mDNS broadcasting. Inside a Docker container the multicast
# stack is restricted, and the gateway's bonjour watchdog has been
# observed to crash the gateway in a tight loop ("service stuck in
# announcing/probing" → exit 1 → supervisord respawn → ~30s cold
# start). Hosted brains have no need to advertise themselves on a LAN
# in any case.
openclaw config set discovery.mdns.mode off \
  || echo "[entrypoint] WARNING: openclaw config set discovery.mdns.mode failed" >&2

# Trim the plugin set to: (1) the agent runtime (`acpx`), and (2) our
# in-image openclaw-to-gbrain-host plugin that connects this brain to
# the GBrain Host's presence channel. The default load pulls browser /
# device-pair / phone-control / talk-voice — none of which are used by
# hosted chat. Skipping them shrinks cold-start from ~30s to ~5s and
# removes a chunk of the gateway's crash surface. Add plugins back to
# the allowlist when a feature actually needs one.
openclaw config set plugins.allow '["acpx","openclaw-to-gbrain-host"]' --strict-json \
  || echo "[entrypoint] WARNING: openclaw config set plugins.allow failed" >&2

# Tell openclaw where to find the in-image plugin (vendored at build
# time from packages/openclaw-to-gbrain-host/ — see
# docker/runtimes/openclaw/Dockerfile and docs/packages.md).
openclaw config set plugins.load.paths \
  '["/opt/openclaw-plugins/openclaw-to-gbrain-host"]' --strict-json \
  || echo "[entrypoint] WARNING: openclaw config set plugins.load.paths failed" >&2

# Trim the bundled skill catalog to ones that work in a Linux server
# runtime. Openclaw's bundled set is workstation-flavored — 1Password
# CLI, Apple Notes, Bear, brew-installed tools, etc. — none of which
# can run here. Without this allowlist they show up in `skills.status`
# (and the mothership UI) as inert noise, falsely implying the brain
# has those abilities. Extend this list as we install more bins (e.g.
# `gh` would unlock the github skill).
openclaw config set skills.allowBundled \
  '["healthcheck","node-connect","skill-creator","taskflow","taskflow-inbox-triage","weather"]' \
  --strict-json \
  || echo "[entrypoint] WARNING: openclaw config set skills.allowBundled failed" >&2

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
