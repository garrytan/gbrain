#!/usr/bin/env bash
# Tenant container entrypoint. Idempotent: running an already-initialized
# brain container must be a no-op.
set -euo pipefail

# Architecture (v2, issue #263):
#   * Phase 1: run as root. chown the /data layout (root:root for the
#     mount, platform:platform for /data/platform, tenant:tenant for
#     /data/tenant), then write the platform-owned brain-metadata.json.
#   * Phase 2: drop to tenant via `runuser -u tenant` for the
#     tenant-side bootstrap (initdb, openclaw config writes,
#     anthropic auth profile).
#   * Phase 3: exec supervisord. supervisord stays root so it can open
#     /dev/stdout dispatchers without permission gymnastics; each
#     [program:*] block uses `user=tenant` to setuid the workload.
#     See invariant #2 in docs/runbooks/harness-runtime-invariants.md.
#
# We tried running supervisord-as-tenant to align parent + children,
# but Fly's init opens fds 1/2 owned-by-root 0600. supervisord-as-tenant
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

# ── Phase 1: root chown phase ────────────────────────────────────────
#
# Idempotent boot chown (runs every time). Fly mounts the tenant
# volume with uid 0; even on subsequent restarts the mountpoint can
# drift. The /data root stays root-owned. Subdirs get per-user
# ownership.
#
# `install -d` is mkdir-or-update — it sets mode + owner without
# touching contents (so re-runs are safe over existing tenant data).
chown root:root /data
chmod 755 /data

install -d -o platform -g platform -m 750 /data/platform
install -d -o tenant   -g tenant   -m 700 /data/tenant

# In case a previous boot landed any tenant content directly under
# the old /data root (we'd never expect this on a fresh-from-scratch
# v2 brain, but defense-in-depth): leave it where it is, just don't
# regress the new subdirs' ownership. Existing brains stay on the
# legacy image entirely (issue #263 cuts new-machines-only scope).

# ── Phase 1.5: platform-owned brain-metadata.json ────────────────────
#
# Self-describing manifest so any operator or future restore script
# `sudo -u platform cat /data/platform/brain-metadata.json` knows what
# they're looking at. Stamped on every boot so a rebuild with a newer
# image overwrites the digest field automatically.
#
# Fields:
#   harness_id           — from HARNESS_ID env (mothership stamps it)
#   layout_version       — pulled from /etc/gbrain-runtime-layout
#                          (baked into the image; v2 today)
#   runtime              — "openclaw" (this Dockerfile's runtime id)
#   openclaw_version     — what's actually on PATH
#   created_at           — write time (boot time, not first-init time)
metadata_file=/data/platform/brain-metadata.json
layout_version=$(cat /etc/gbrain-runtime-layout 2>/dev/null || echo "unknown")
openclaw_version=$(openclaw --version 2>/dev/null | head -1 || echo "unknown")
created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

# Preserve created_at across reboots: only stamp it on first write.
if [ -f "$metadata_file" ]; then
  prev_created_at=$(jq -r '.created_at // empty' "$metadata_file" 2>/dev/null || echo "")
  if [ -n "$prev_created_at" ]; then
    created_at="$prev_created_at"
  fi
fi

jq -n \
  --arg harness_id "${HARNESS_ID:-unknown}" \
  --arg layout_version "$layout_version" \
  --arg runtime "openclaw" \
  --arg openclaw_version "$openclaw_version" \
  --arg created_at "$created_at" \
  '{harness_id: $harness_id, layout_version: $layout_version, runtime: $runtime, openclaw_version: $openclaw_version, created_at: $created_at}' \
  > "$metadata_file.tmp"
mv "$metadata_file.tmp" "$metadata_file"
chown platform:platform "$metadata_file"
chmod 644 "$metadata_file"

# ── Phase 2: tenant-side bootstrap ───────────────────────────────────
#
# Run all the tenant-owned config writes as the tenant user via
# runuser. HOME is forced to /data/tenant (the volume) because
# runuser otherwise resets HOME to tenant's /etc/passwd entry
# (/home/tenant) — which would write configs off-volume on a fresh
# container, then crashloop the supervised gateway with "Missing
# config" on first restart. See invariant #3 in
# docs/runbooks/harness-runtime-invariants.md.
runuser -u tenant -- bash <<'TENANT_PHASE'
set -euo pipefail

# Force HOME onto the persistent volume. Match the Dockerfile's
# `ENV HOME=/data/tenant` and the supervised programs'
# `environment="HOME=/data/tenant"`.
export HOME=/data/tenant

mkdir -p "$HOME/.gbrain"

# Postgres demands mode 0700 on the data dir and refuses to start
# otherwise. The umask covers every file initdb creates; runuser
# inherits this for the whole TENANT_PHASE block.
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
    --encoding=UTF8 --locale=C --auth-local=trust --no-instructions --username=tenant

  # Single-tenant tuning. Keep this minimal — every knob is a
  # contract we maintain across Postgres versions.
  # - listen_addresses = 'localhost' → loopback TCP only, no network.
  # - max_connections = 20 → gbrain serve + a couple ad-hoc psql.
  # - shared_buffers = 256MB → ~4% of the 6GB tenant RAM budget.
  # - wal_level = minimal + max_wal_senders = 0 → no replication.
  # - fsync = on / synchronous_commit = on → volume persistence.
  # - log_min_duration_statement = 1000ms → slow queries to stderr.
  cat > "$HOME/.gbrain/pg/postgresql.conf.local" <<'CONF'
# Listen on loopback TCP only. Same trust boundary as a unix socket
# would be (only the tenant user inside the container reaches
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
  # the only thing that can reach 127.0.0.1:5432 is the tenant user
  # inside the container.
  cat > "$HOME/.gbrain/pg/pg_hba.conf" <<'HBA'
# TYPE  DATABASE  USER  ADDRESS         METHOD
local   all       all                   trust
host    all       all   127.0.0.1/32    trust
host    all       all   ::1/128         trust
HBA

  # Boot a temporary single-tenant server, create the gbrain database
  # + run gbrain init (which connects to apply the schema), then stop
  # it. supervisord owns the long-lived process from here.
  echo "[entrypoint] starting temp postgres for bootstrap"
  if ! /usr/lib/postgresql/17/bin/pg_ctl -D "$HOME/.gbrain/pg" \
       -l "$HOME/.gbrain/pg/bootstrap.log" \
       -w -t 30 start; then
    echo "[entrypoint] FATAL: temp postgres failed to start" >&2
    echo "--- bootstrap.log ---" >&2
    cat "$HOME/.gbrain/pg/bootstrap.log" >&2 || true
    exit 1
  fi

  /usr/lib/postgresql/17/bin/psql -h 127.0.0.1 -U tenant -d postgres \
    -c 'CREATE DATABASE gbrain;'

  gbrain init --url "postgresql://tenant@127.0.0.1:5432/gbrain"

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
#
# `contextWindow` + `maxTokens` are stamped explicitly per model.
# openclaw >= 2026.4.14 hard-fails the Anthropic transport with
# "Anthropic Messages transport requires a positive maxTokens value
# for <provider>/<id>" when a custom-provider model entry omits
# maxTokens (`src/agents/anthropic-transport-stream.ts`). Relying on
# openclaw's `applyModelDefaults` to fill the value is brittle —
# anything that reads the raw config before materialization sees
# `undefined` and the request throws. Setting it here makes the value
# load-bearing on disk so every reader sees a positive integer.
if [ -n "${ANTHROPIC_BASE_URL:-}" ] && [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  default_model="anthropic-via-mothership/claude-haiku-4-5-20251001"
  use_proxy=1
else
  default_model="anthropic/claude-sonnet-4-5"
  use_proxy=0
fi

# BEGIN MOTHERSHIP_STOMP (generated by GBrain.Harnesses.OpenClaw.Config.MothershipFields)
# The jq filter + arg list below is generated from
# `GBrain.Harnesses.OpenClaw.Config.MothershipFields`. To change
# what gets stamped, edit the module and run
# `mix gbrain.runtime.entrypoint.gen`. A CI test fails the build
# if the embedded block drifts from the generator output.

# Tenant-additions file for plugin allowlist (see
# /usr/local/bin/openclaw-allowlist-add header). Each line is one
# plugin name; we merge them into `plugins.allow` below so the tenant
# can add their own plugins without ever directly editing openclaw.json
# (which the mothership stomps).
tenant_additions_file="$HOME/.openclaw/tenant-allowlist-additions.txt"
mothership_plugins_json='["acpx", "openclaw-to-gbrain-host"]'
if [ -f "$tenant_additions_file" ]; then
  # Strip blank/comment lines + dedupe; cap at 32 entries as a sanity
  # ceiling. jq -R reads raw lines and -s slurps them into an array.
  tenant_plugins_json=$(grep -vE '^\s*(#|$)' "$tenant_additions_file" \
    | head -32 \
    | jq -R . \
    | jq -s 'unique')
else
  tenant_plugins_json='[]'
fi
echo "$current_config" | jq \
  --arg token "$GATEWAY_AUTH_TOKEN" \
  --arg anthropic_base "${ANTHROPIC_BASE_URL:-}" \
  --arg anthropic_key "${ANTHROPIC_API_KEY:-}" \
  --arg default_model "$default_model" \
  --argjson use_proxy "$use_proxy" \
  --argjson mothership_plugins "$mothership_plugins_json" \
  --argjson tenant_plugins "$tenant_plugins_json" \
  '. as $base | $base + {
    "agents": (($base.agents // {}) + {
      "defaults": ((($base.agents // {}).defaults // {}) + {
        "model": $default_model,
        "pdfModel": $default_model,
        "timeoutSeconds": 600,
        "sandbox": {"mode": "off"}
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
              {
                "id": "claude-haiku-4-5-20251001",
                "name": "claude-haiku-4-5-20251001",
                "contextWindow": 200000,
                "maxTokens": 16000
              },
              {
                "id": "claude-sonnet-4-6",
                "name": "claude-sonnet-4-6",
                "contextWindow": 200000,
                "maxTokens": 64000
              }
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
    "tools": (($base.tools // {}) + {
      "profile": "minimal",
      "alsoAllow": ["group:fs", "group:web", "group:runtime", "group:sessions", "group:memory"],
      "deny": [],
      "elevated": {"enabled": false}
    }),
    "plugins": (($base.plugins // {}) + {
      "allow": ($mothership_plugins + $tenant_plugins | unique),
      "load": ((($base.plugins // {}).load // {}) + {
        "paths": ["/opt/openclaw-plugins/openclaw-to-gbrain-host"]
      })
    }),
    "skills": (($base.skills // {}) + {
      "allowBundled": ["healthcheck", "node-connect", "skill-creator", "taskflow", "taskflow-inbox-triage", "weather"]
    })
  }' > "$config_file.tmp" && mv "$config_file.tmp" "$config_file"
# END MOTHERSHIP_STOMP

# `openclaw mcp set` registers the gbrain MCP server in a separate
# config layer (~/.openclaw/mcp/), so the jq merge above doesn't
# cover it. This call is fast (~3s) — keeping the CLI invocation.
openclaw mcp set gbrain '{"command":"gbrain","args":["serve"]}' \
  || echo "[entrypoint] WARNING: openclaw mcp set gbrain failed" >&2

# Garry's List editing tools — only for the GL org's brains. The
# mothership injects GARRYSLIST_MCP_URL + _TOKEN into env (build_env)
# only when this harness's org is the GL org; absent otherwise, so this
# is a no-op for every other brain. transport=streamable-http because
# GL's MCP only speaks the current spec (openclaw defaults to legacy
# SSE if omitted). Non-fatal, mirroring the gbrain set above.
if [ -n "${GARRYSLIST_MCP_URL:-}" ] && [ -n "${GARRYSLIST_MCP_TOKEN:-}" ]; then
  openclaw mcp set garryslist "{\"url\":\"${GARRYSLIST_MCP_URL}\",\"transport\":\"streamable-http\",\"headers\":{\"Authorization\":\"Bearer ${GARRYSLIST_MCP_TOKEN}\"}}" \
    || echo "[entrypoint] WARNING: openclaw mcp set garryslist failed" >&2
fi

# Boot-time security audit. Tagged with a sentinel prefix so mothership
# log scrapers (GBrain.Harnesses.OpenClaw.SecurityAudit) can lift the
# JSON out of the rest of the boot noise. --fix applies the narrow set
# of safe remediations openclaw supports (file perms tightening, group
# policy `open`→`allowlist`, redactSensitive on); everything else
# surfaces as a finding for operator triage.
#
# Non-fatal: if the audit itself crashes (e.g. transient JSON parse
# error in an upstream openclaw build), don't wedge the brain. We'd
# rather boot without an audit row than refuse to boot at all.
audit_log="$HOME/.openclaw/security-audit.last.json"
audit_marker="GBRAIN_SECURITY_AUDIT_JSON"
if openclaw security audit --fix --json > "$audit_log" 2>/dev/null; then
  echo "[entrypoint] $audit_marker BEGIN"
  cat "$audit_log"
  echo
  echo "[entrypoint] $audit_marker END"
else
  echo "[entrypoint] WARNING: openclaw security audit failed; continuing boot" >&2
fi

# NOTE: the earlier `openclaw agent -m "Bootstrap..."` background call
# that wrote $HOME/AGENTS.md is gone. It spawned a child openclaw agent
# CLI that re-loaded the openclaw-to-gbrain-host plugin and crashed
# trying to bind :18790 (the warm gateway already had it). The agent
# works fine without a pre-baked AGENTS.md — skills auto-load via
# openclaw config + bundled skill discovery, and the brain-first
# protocol falls out of the gbrain MCP tool descriptions. If we want
# a richer per-tenant AGENTS.md back, write it as a static template
# baked into /opt/ instead of asking an LLM to generate one at boot.

TENANT_PHASE

# ── Phase 3: hand off to supervisord ─────────────────────────────────
exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/services.conf
