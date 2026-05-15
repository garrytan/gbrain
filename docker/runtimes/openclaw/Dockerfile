FROM oven/bun:1

RUN apt-get update && apt-get install -y \
    python3 python3-pip python3-venv git supervisor curl ca-certificates jq \
    && rm -rf /var/lib/apt/lists/*

RUN curl -LsSf https://astral.sh/uv/install.sh | sh -s -- --quiet \
    && mv /root/.local/bin/uv /usr/local/bin/uv \
    && mv /root/.local/bin/uvx /usr/local/bin/uvx

RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

ARG OPENCLAW_VERSION=2026.4.15
RUN npm install -g openclaw@${OPENCLAW_VERSION}

RUN useradd --create-home --home-dir /home/gbrain --shell /bin/bash gbrain

RUN git clone --depth 1 https://github.com/garrytan/gbrain.git /opt/gbrain \
    && cd /opt/gbrain \
    && bun install

RUN printf '#!/usr/bin/env bash\nexec bun run /opt/gbrain/src/cli.ts "$@"\n' > /usr/local/bin/gbrain \
    && chmod +x /usr/local/bin/gbrain

RUN mkdir -p /data && chown -R gbrain:gbrain /data /opt/gbrain /home/gbrain

# Pre-built email collector — the deterministic "code for data" layer the
# email-to-brain recipe already calls for. See docker/runtimes/openclaw/email-collector/README.md
# for why this ships pre-built instead of LLM-authored per install.
COPY docker/runtimes/openclaw/email-collector/collector.mjs /opt/email-collector/collector.mjs
RUN chmod +x /opt/email-collector/collector.mjs \
    && printf '#!/usr/bin/env bash\nexec /usr/bin/node /opt/email-collector/collector.mjs "$@"\n' \
       > /usr/local/bin/gbrain-email-collector \
    && chmod +x /usr/local/bin/gbrain-email-collector

# Hosted-mode recipes — markdown files the openclaw agent reads when a user's
# message matches a recipe's `triggers:`. Discovery path is the `AGENTS.md`
# file the entrypoint writes at the workspace root, which openclaw reads as
# session context.
COPY priv/recipes /opt/gbrain-recipes

# OpenClaw plugin: serves this brain's notes + cron over HTTP under
# /gbrain/* so the GBrain Host's workspace UI can read them. See
# packages/openclaw-to-gbrain-host/README.md for what + why + the
# env vars it expects (HARNESS_ID, GATEWAY_AUTH_TOKEN).
COPY packages/openclaw-to-gbrain-host /opt/openclaw-plugins/openclaw-to-gbrain-host
RUN cd /opt/openclaw-plugins/openclaw-to-gbrain-host && bun install --production --frozen-lockfile

COPY docker/runtimes/openclaw/supervisord.conf /etc/supervisor/conf.d/services.conf
COPY docker/runtimes/openclaw/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# NOTE: entrypoint runs as root, chowns /data to gbrain, then writes
# all the per-tenant config under $HOME=/data via runuser -u gbrain.
# supervisord runs as root (so it can open /dev/stdout dispatchers
# without permission gymnastics) but each [program:*] block uses
# `user=gbrain` to setuid the workload. Without the chown,
# /data/.openclaw lands as root on first boot and gbrain can't
# mkdir under it on subsequent boots — the brain wedges into a
# permission-denied crash loop.
ENV HOME=/data
WORKDIR /data

# Customer-data persistence. Declared late so the directive applies
# after the gbrain user has chowned the directory above. Fly mounts a
# named volume here (`lib/gbrain/infra/adapters/fly.ex` creates one per
# tenant app); this directive is the documented intent + the safety
# net for any non-Fly `docker run` without an explicit mount.
#
# The contract we make with `HOME=/data + VOLUME /data` is:
# **everything written under `$HOME` survives container restarts and
# image redeploys.** Code lives in the image (under `/opt/`, baked at
# build); state lives on the volume (under `/data/`). The split lets
# us roll runtime images forward without touching customer data, and
# lets us scale a volume without rebaking an image.
#
# State directories the runtime writes (all under /data via HOME):
#
#   .gbrain/
#     brain.pglite/   — PGLite brain (Postgres data dir)
#     config.json     — engine choice + DB path
#     preferences.json
#     migrations/     — schema migration state
#
#   .openclaw/
#     openclaw.json     — gateway + provider config + plugin allow-list
#     openclaw.json.bak.* — config rotation backups
#     agents/main/sessions/  — chat transcripts (the agent's memory)
#     agents/main/agent/auth-profiles.json — provider auth
#     identity/         — device identity (needed to re-pair with mothership)
#     devices/          — paired-devices registry
#     cron/             — scheduled jobs
#     flows/            — autopilot flow state
#     subagents/        — running subagent state
#     tasks/            — task queue
#     canvas/           — openclaw canvas state
#     workspace/        — workspace metadata
#     exec-approvals.json — accepted exec scopes
#     logs/             — openclaw process logs (also in stdout)
#
#   AGENTS.md           — workspace bootstrap (regenerating costs an LLM call)
#   ingests/, watches/  — gbrain ingest queue + file watchers
#   bin/                — gbrain-installed CLI binaries (if any)
#   .bun/, .npm/, .codex/ — package-manager caches (warm-cache only)
#   bootstrap-agents-md.log — one-time bootstrap output, useful for debug
#
# **What's NOT on the volume (image-baked, lost on rebuild):**
#
#   /opt/gbrain/                   — gbrain source + bundled skills
#   /opt/gbrain-recipes/           — hosted-mode recipes
#   /opt/openclaw-plugins/         — our HTTP plugin (notes/cron/gbrain-call)
#   /usr/local/bin/{openclaw,gbrain,gbrain-email-collector}
#
# These are versioned with the runtime image and redeployed together.
# If a future feature lets users install plugins or skills at runtime,
# make sure those land under `$HOME/.openclaw/plugins/` or
# `$HOME/.gbrain/skills/` (i.e., on the volume) — not under /opt.
VOLUME /data

# L1 healthcheck (per docs/healthcheck.md). Probes the openclaw
# gateway's /healthz endpoint every 15s after a 30s boot grace. Three
# consecutive failures flip Docker's `.State.Health.Status` to
# "unhealthy" — mothership reads that via
# `Adapters.Docker.machine_health/2`. (Memory's gbrain runtime uses
# /health; openclaw uses /healthz — different upstreams.)
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:18789/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
