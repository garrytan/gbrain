#!/usr/bin/env bash
# Tenant container entrypoint. Idempotent: running an already-initialized
# brain container must be a no-op.
set -euo pipefail

# Architecture: stay root, write configs as gbrain via runuser, exec
# supervisord as root. supervisord's per-program `user=gbrain` setuids
# each program (openclaw gateway, autopilot, …) so the *workload*
# stays sandboxed — defense-in-depth still holds against an LLM
# jailbreak or a supply-chain compromise in openclaw / our plugin.
#
# We tried running supervisord-as-gbrain to align parent + children,
# but Fly's init opens fds 1/2 owned-by-root 0600. supervisord-as-gbrain
# can `write` to its inherited stdout fine but fails to *open* the
# logfile path /dev/stdout when making child-program dispatchers,
# crashing with EACCES (staging 2026-04-29). Parent-as-root sidesteps
# the whole class of "what perm does this fd need" bugs.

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

# Fly mounts the tenant volume with uid 0; gbrain can't mkdir under
# it without a chown. Idempotent across restarts.
chown -R gbrain:gbrain /data

# Run all the gbrain-owned config writes as the gbrain user via
# runuser. HOME=/data is set in the Dockerfile and inherited; the
# script-fragment runs with all the env vars we set above
# (GATEWAY_AUTH_TOKEN, ANTHROPIC_API_KEY, …).
runuser -u gbrain -- bash <<'GBRAIN_PHASE'
set -euo pipefail

# runuser resets HOME to gbrain's /etc/passwd entry (/home/gbrain).
# We want the per-tenant home on the persistent volume — match the
# Dockerfile's `ENV HOME=/data` so configs land where the supervised
# `openclaw gateway` (also HOME=/data via supervisord.conf) will
# look for them. Without this override the gateway boots with
# "Missing config" and crashes on every restart.
export HOME=/data

mkdir -p "$HOME/.gbrain"

if [ ! -e "$HOME/.gbrain/brain.pglite" ]; then
  echo "[entrypoint] initializing brain (pglite) at $HOME/.gbrain/brain.pglite"
  gbrain init --pglite
else
  echo "[entrypoint] brain already initialized"
fi

# PGLite is Postgres-in-WASM. The synthetic "postmaster.pid" it writes
# can't be cleaned up if the Node host crashes (OOM, SIGKILL, abrupt
# container exit) — there's no real OS process to attach a shutdown
# hook to. Subsequent `gbrain` invocations then refuse to open PGLite
# with a misleading "WASM Aborted()" error.
#
# Single-tenant container ⇒ no other PGLite holder can exist at boot.
# Removing this file before supervisord starts is always safe and
# unwedges the data dir.
pid_file="$HOME/.gbrain/brain.pglite/postmaster.pid"
if [ -f "$pid_file" ]; then
  echo "[entrypoint] removing stale PGLite postmaster.pid"
  rm -f "$pid_file"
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
config_file="$HOME/.openclaw/openclaw.json"
mkdir -p "$(dirname "$config_file")"

current_config=$(cat "$config_file" 2>/dev/null || echo '{}')

# When ANTHROPIC_BASE_URL is set (mothership inference proxy enabled),
# route Anthropic traffic through a custom provider so the API key
# stays on the mothership. The provider id matches the agent default
# model prefix below.
if [ -n "${ANTHROPIC_BASE_URL:-}" ] && [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  default_model="anthropic-via-mothership/claude-haiku-4-5-20251001"
  use_proxy=1
else
  default_model="anthropic/claude-sonnet-4-5"
  use_proxy=0
fi

echo "$current_config" | jq \
  --arg token "$GATEWAY_AUTH_TOKEN" \
  --arg anthropic_base "${ANTHROPIC_BASE_URL:-}" \
  --arg anthropic_key "${ANTHROPIC_API_KEY:-}" \
  --arg default_model "$default_model" \
  --argjson use_proxy "$use_proxy" \
  '. as $base | $base + {
    "agents": (($base.agents // {}) + {
      "defaults": ((($base.agents // {}).defaults // {}) + {
        "model": $default_model,
        "pdfModel": $default_model,
        "timeoutSeconds": 600
      })
    }),
    "models": (if $use_proxy == 1 then
      (($base.models // {}) + {
        "mode": "merge",
        "providers": ((($base.models // {}).providers // {}) + {
          "anthropic-via-mothership": {
            "baseUrl": $anthropic_base,
            "apiKey": $anthropic_key,
            "api": "anthropic-messages",
            "models": [
              {"id": "claude-haiku-4-5-20251001", "name": "claude-haiku-4-5-20251001"},
              {"id": "claude-sonnet-4-6", "name": "claude-sonnet-4-6"}
            ]
          }
        })
      })
    else
      ($base.models // {})
    end),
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
GBRAIN_PHASE

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/services.conf
