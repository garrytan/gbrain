FROM oven/bun:1

RUN apt-get update && apt-get install -y \
    python3 python3-pip python3-venv git supervisor curl ca-certificates jq \
    postgresql-17 postgresql-client-17 postgresql-17-pgvector \
    && pg_dropcluster --stop 17 main \
    && rm -rf /var/lib/apt/lists/*
# PostgreSQL 17 (Debian trixie stock) is the brain's storage backend.
# We need real Postgres instead of gbrain's PGLite default because
# hosted agents emit parallel tool_use blocks (Sonnet/Haiku/Opus
# default behavior), and PGLite is single-writer by design —
# concurrent put_page calls corrupt the data dir mid-write. Real
# Postgres handles concurrency natively via MVCC.
#
# Debian's postgresql-common postinst auto-creates a 5432 cluster at
# /var/lib/postgresql/17/main on install; we don't want it running.
# pg_dropcluster removes it so only OUR per-tenant cluster (initdb'd
# by the entrypoint into /data/.gbrain/pg) ever boots.
#
# Stock Debian PG instead of the PGDG repo — PGDG's arm64 packages
# pull a libicu version that isn't in bookworm's main sources, which
# breaks local arm64 builds on Apple Silicon. Stock bookworm PG 15
# works on both arm64 + amd64 with zero extra repo setup, and PG 15
# vs 16 makes no difference for our single-tenant workload.
# See docs/plans/postgres-in-container.md.

RUN curl -LsSf https://astral.sh/uv/install.sh | sh -s -- --quiet \
    && mv /root/.local/bin/uv /usr/local/bin/uv \
    && mv /root/.local/bin/uvx /usr/local/bin/uvx

RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# Skills openclaw bundles that physically can't run on a server —
# either macOS-app integrations or local-hardware/local-terminal
# integrations. They show up in the workspace UI as "Blocked — Needs
# setup" and confuse customers who'll never have the desktop
# prerequisites. Strip them off disk so the catalog only lists skills
# that could conceivably work in a Linux container.
#
# Server-friendly bundled skills (notion, slack, github, gemini,
# discord, taskflow, …) stay in place. Whether a given one is
# currently *enabled* is governed separately by the entrypoint's
# `skills.allowBundled` config — this list is about physical
# feasibility, not policy.
# macOS-app skills + local-hardware/local-network skills. Anything
# ambiguous (e.g. tmux, video-frames, canvas) stays in — easier to
# add a name later than to find we broke a useful skill.
ARG DESKTOP_ONLY_SKILLS="apple-notes apple-reminders bear-notes blucli camsnap eightctl imsg openhue peekaboo sonoscli spotify-player things-mac voice-call"

ARG OPENCLAW_VERSION=2026.5.12
RUN npm install -g openclaw@${OPENCLAW_VERSION} \
    && skills_dir=/usr/lib/node_modules/openclaw/skills \
    && if [ -d "$skills_dir" ]; then \
         for skill in $DESKTOP_ONLY_SKILLS; do \
           rm -rf "$skills_dir/$skill"; \
         done; \
         echo "[trim-desktop-skills] removed: $DESKTOP_ONLY_SKILLS"; \
       fi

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
#
# openclaw 2026.5.12 rejects plugin entries pointing at .ts source
# ("package install requires compiled runtime output for TypeScript
# entry ./src/index.ts"). The plugin's `main` + `openclaw.extensions`
# both point at ./dist/index.js, so we build the TS to JS as part of
# the image. `bun install` keeps devDependencies skipped via the
# default production flag below — bun build itself is built into the
# bun binary, no compiler dep required.
COPY packages/openclaw-to-gbrain-host /opt/openclaw-plugins/openclaw-to-gbrain-host
RUN cd /opt/openclaw-plugins/openclaw-to-gbrain-host \
    && bun install --production --frozen-lockfile \
    && bun run build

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
# State directories the runtime writes (all under /data via HOME).
# Audited 2026-05-15 against a live fresh-provision harness; if you
# add a new write location, update this inventory too.
#
#   /data/.gbrain/                   — brain
#     pg/                            — PostgreSQL 17 data directory.
#                                      Mode 0700, owned gbrain:gbrain.
#                                      Standard PG layout (PG_VERSION,
#                                      postgresql.conf, base/, pg_wal/,
#                                      pg_xact/, …).
#     pg/postgresql.conf.local       — single-tenant tuning override
#                                      written by the entrypoint on
#                                      first init. Sets
#                                      listen_addresses='localhost'
#                                      so gbrain connects via a
#                                      standard TCP URL (the CLI's
#                                      URL parser doesn't honor
#                                      libpq's host= query param).
#                                      Loopback-only with trust auth
#                                      in pg_hba.conf — same trust
#                                      boundary as the rest of the
#                                      container.
#
#   /data/.openclaw/                 — agent state
#     openclaw.json                  — gateway + provider config +
#                                      plugin allow-list + MCP servers
#     openclaw.json.bak[.N]          — config rotation backups
#     openclaw.json.clobbered.<iso>  — manual-edit safety copies
#     agents/main/sessions/          — chat transcripts (agent memory)
#     agents/main/agent/auth-profiles.json — provider auth
#     identity/                      — device identity (needed to re-pair
#                                      with mothership across restarts)
#     devices/                       — paired-devices registry
#     canvas/                        — openclaw canvas state
#     tasks/                         — task queue
#     workspace/                     — workspace metadata
#     logs/                          — gateway process logs (also stdout)
#     exec-approvals.json            — accepted exec scopes
#     update-check.json              — openclaw self-update bookkeeping
#
#   /data/AGENTS.md                  — workspace bootstrap (regenerating
#                                      costs an LLM call; preserve it)
#   /data/bootstrap-agents-md.log    — one-shot AGENTS.md bootstrap log,
#                                      useful for postmortems
#
#   /data/.bun/, /data/.npm/, /data/.codex/
#                                    — package-manager caches. Warm-only;
#                                      losing them costs a re-download
#                                      next install. Not load-bearing.
#
#   /data/lost+found/                — ext4 filesystem artifact, not user
#                                      data. Owned by the volume itself.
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

# The actual mount: one Fly volume per tenant lands here via the API
# (see lib/gbrain/infra/adapters/fly.ex create_machine/2).
VOLUME /data

# The two sub-paths below are NOT separate volumes — they live inside
# /data above. They're declared as VOLUME purely as scannable signal:
# any reader (human or LLM) skimming this Dockerfile sees the two
# load-bearing state roots without having to read the comment block.
#
# Both follow the standard Unix dotfile convention: each CLI writes
# under $HOME/.<toolname>/, and ENV HOME=/data (below) anchors $HOME
# to the volume. Without HOME=/data, these would land in /root or
# /home/gbrain and vanish on container restart.
VOLUME /data/.gbrain
VOLUME /data/.openclaw

# L1 healthcheck (per docs/healthcheck.md). Probes the openclaw
# gateway's /healthz endpoint every 15s after a 30s boot grace. Three
# consecutive failures flip Docker's `.State.Health.Status` to
# "unhealthy" — mothership reads that via
# `Adapters.Docker.machine_health/2`. (Memory's gbrain runtime uses
# /health; openclaw uses /healthz — different upstreams.)
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:18789/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
