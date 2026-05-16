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

# Postgres demands mode 0700 on the data dir and refuses to start
# otherwise. The umask covers every file initdb creates; runuser
# inherits this for the whole GBRAIN_PHASE block.
umask 0077

# initdb is one-shot — sentinel is the PG_VERSION file Postgres writes
# at the data-dir root after a successful init. Existing volumes
# (re-runs of the entrypoint after a restart) skip this entirely.
#
# initdb refuses to write into a non-empty directory, so we let it
# create $HOME/.gbrain/pg from scratch, THEN mkdir the socket subdir.
if [ ! -f "$HOME/.gbrain/pg/PG_VERSION" ]; then
  echo "[entrypoint] initdb -> $HOME/.gbrain/pg"
  /usr/lib/postgresql/17/bin/initdb -D "$HOME/.gbrain/pg" \
    --encoding=UTF8 --locale=C --auth-local=trust --no-instructions

  # Single-tenant tuning. Keep this minimal — every knob is a
  # contract we maintain across Postgres versions.
  # - listen_addresses = '' → unix socket only, no TCP listener.
  # - max_connections = 20 → gbrain serve + a couple ad-hoc psql.
  # - shared_buffers = 256MB → ~4% of the 6GB tenant RAM budget.
  # - wal_level = minimal + max_wal_senders = 0 → no replication.
  # - fsync = on / synchronous_commit = on → volume persistence.
  # - log_min_duration_statement = 1000ms → slow queries to stderr.
  cat > "$HOME/.gbrain/pg/postgresql.conf.local" <<'CONF'
# Listen on loopback TCP only. Same trust boundary as a unix socket
# would be (only the gbrain user inside the container reaches
# 127.0.0.1), but gbrain's CLI URL parser handles standard
# host:port URLs cleanly; the libpq host= query param doesn't survive
# its parsing.
listen_addresses = 'localhost'
unix_socket_directories = ''
max_connections = 20
shared_buffers = 256MB
effective_cache_size = 1GB
work_mem = 16MB
maintenance_work_mem = 64MB
wal_level = minimal
max_wal_senders = 0
fsync = on
synchronous_commit = on
checkpoint_completion_target = 0.9
log_min_duration_statement = 1000ms
log_line_prefix = '%t [%p] '
CONF
  echo "include 'postgresql.conf.local'" >> "$HOME/.gbrain/pg/postgresql.conf"

  # Override default pg_hba so loopback gets trust auth too. Defaults
  # are `host all all 127.0.0.1/32 scram-sha-256`; we have no users
  # set up with passwords so that bounces. `trust` is correct here:
  # the only thing that can reach 127.0.0.1:5432 is gbrain itself,
  # running as the same uid as postgres.
  cat > "$HOME/.gbrain/pg/pg_hba.conf" <<'HBA'
# TYPE  DATABASE  USER  ADDRESS         METHOD
local   all       all                   trust
host    all       all   127.0.0.1/32    trust
host    all       all   ::1/128         trust
HBA

  # Boot a temporary single-tenant server, create the gbrain database
  # + run gbrain init (which connects to apply the schema), then stop
  # it. supervisord owns the long-lived process from here.
  #
  # `pg_ctl start` runs postgres in the background and watches for it
  # to be ready. `-l` is required (it complains otherwise); we tail
  # it on failure so we don't lose the error reason.
  echo "[entrypoint] starting temp postgres for bootstrap"
  if ! /usr/lib/postgresql/17/bin/pg_ctl -D "$HOME/.gbrain/pg" \
       -l "$HOME/.gbrain/pg/bootstrap.log" \
       -w -t 30 start; then
    echo "[entrypoint] FATAL: temp postgres failed to start" >&2
    echo "--- bootstrap.log ---" >&2
    cat "$HOME/.gbrain/pg/bootstrap.log" >&2 || true
    exit 1
  fi

  /usr/lib/postgresql/17/bin/psql -h 127.0.0.1 -U gbrain -d postgres \
    -c 'CREATE DATABASE gbrain;'

  gbrain init --url "postgresql://gbrain@127.0.0.1:5432/gbrain"

  /usr/lib/postgresql/17/bin/pg_ctl -D "$HOME/.gbrain/pg" stop -m fast
  rm -f "$HOME/.gbrain/pg/bootstrap.log"
else
  echo "[entrypoint] postgres data dir already initialized"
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

    prompt="Bootstrap this workspace. The brain is already initialized (PostgreSQL at \$HOME/.gbrain/pg, gbrain is configured to connect over a unix socket). Run the gbrain setup skill's AGENTS.md injection step ONLY — skip install, skip brain init, skip first import. The AGENTS.md you write MUST include: (1) a pointer to /opt/gbrain/skills/RESOLVER.md with instructions to consult it on every inbound, (2) the brain-first lookup protocol from skills/brain-ops, (3) the always-on signal-detector + brain-ops skills, (4) an additional section listing hosted-mode recipes from /opt/gbrain-recipes/ (read each file's YAML frontmatter for id and description), with instructions to read and follow any recipe whose triggers match the user's message. Write the file to \$HOME/AGENTS.md. Confirm with a one-line summary."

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
