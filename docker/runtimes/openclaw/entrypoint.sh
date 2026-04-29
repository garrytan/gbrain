#!/usr/bin/env bash
# Tenant container entrypoint. Idempotent: running an already-initialized
# brain container must be a no-op.
set -euo pipefail

# Two-phase entry: when invoked as root (Fly's default for
# containers without USER), set up everything that requires root
# *and* fix permissions on resources we'll need as gbrain, then
# re-exec as gbrain. The user split is real defense-in-depth — an
# LLM jailbreak or a supply-chain compromise in openclaw/our plugin
# can only mutate gbrain-owned files, not /etc, /usr/lib, /opt, or
# the entrypoint itself.
#
# What we have to fix-up before the privilege drop:
#
#   - /data: Fly mounts the tenant volume with uid 0; gbrain can't
#     mkdir under it without a chown.
#   - /dev/stdout, /dev/stderr: Fly's init opens these as root with
#     0600. Without chmod, supervisord (which runs as gbrain at the
#     end of this script) crashes with PermissionError. Surfaced on
#     staging 2026-04-29.
#
# Each new permission bug = another fix-up here. Don't be tempted
# to "just run as root" — that gives up the defense.
if [ "$(id -u)" = "0" ]; then
  chown -R gbrain:gbrain /data
  chmod 666 /dev/stdout /dev/stderr 2>/dev/null || true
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

# Write openclaw.json directly via jq instead of running ~10
# `openclaw config set` invocations. Each `openclaw config set`
# cold-starts node (~70s in openclaw 2026.4.15 on a shared-cpu Fly
# machine) — the chain took ~10 minutes and made supervisord wait
# that long before starting. Writing the file once is microseconds.
#
# The keys we set:
#   - agents.defaults.model: pin the chat model.
#   - gateway.mode=local: the gateway runs inside the container.
#   - gateway.bind=lan: bind to all interfaces (Phase 2 — Fly's
#     6PN layer is what gates external reachability).
#   - gateway.auth.{mode,token}: shared-secret token at WS connect.
#   - gateway.remote.token: same token, used by the in-container
#     CLI (e.g. `openclaw gateway health` from the plugin probe).
#   - discovery.mdns.mode=off: mDNS doesn't work in a container.
#   - plugins.allow: trim to agent runtime + our plugin.
#   - plugins.load.paths: where to find our plugin.
#   - skills.allowBundled: trim to skills that work in a Linux server.
config_file="$HOME/.openclaw/openclaw.json"
mkdir -p "$(dirname "$config_file")"

current_config=$(cat "$config_file" 2>/dev/null || echo '{}')

echo "$current_config" | jq \
  --arg token "$GATEWAY_AUTH_TOKEN" \
  '. as $base | $base + {
    "agents": (($base.agents // {}) + {
      "defaults": ((($base.agents // {}).defaults // {}) + {
        "model": "anthropic/claude-sonnet-4-5"
      })
    }),
    "gateway": (($base.gateway // {}) + {
      "mode": "local",
      "bind": "lan",
      "auth": {"mode": "token", "token": $token},
      "remote": (($base.gateway // {}).remote // {} | . + {"token": $token})
    }),
    "discovery": (($base.discovery // {}) + {
      "mdns": {"mode": "off"}
    }),
    "plugins": (($base.plugins // {}) + {
      "allow": ["acpx", "openclaw-to-gbrain-host"],
      "load": ((($base.plugins // {}).load // {}) + {
        "paths": ["/opt/openclaw-plugins/openclaw-to-gbrain-host"]
      })
    }),
    "skills": (($base.skills // {}) + {
      "allowBundled": ["healthcheck", "node-connect", "skill-creator", "taskflow", "taskflow-inbox-triage", "weather"]
    })
  }' > "$config_file.tmp" && mv "$config_file.tmp" "$config_file"

# `openclaw mcp set` registers the gbrain MCP server in a separate
# config layer (~/.openclaw/mcp/), so the jq merge above doesn't
# cover it. This call is fast (~3s) — keeping the CLI invocation.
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
