# Three-tier filesystem contract (see #249, the managed-harness lockdown epic).
#
# Every path in this image falls into exactly one tier. The tier dictates
# ownership + writability at runtime; getting this wrong is how
# tenant-escape and "agent stomped X" bugs happen.
#
#   1. System (root-owned, read-only at runtime)
#      Everything under `/opt/*`, `/usr/*`, `/etc/*`, plus the entrypoint
#      and supervisord config. Baked into the image, redeployed by image
#      rolls — never mutated at runtime. **The tenant workload must not be
#      able to write here.** If you add a new directory under `/opt/`,
#      DO NOT chown it to gbrain (or any non-root user). bun/npm/apt
#      installs that run as root already produce root-owned trees; leave
#      them that way.
#
#   2. Agent-editable config (gbrain-owned, on the volume)
#      `/data/.openclaw/openclaw.json` + friends. Written by the agent
#      via openclaw; mothership reconciles certain fields at boot. Lives
#      on the volume so it survives restarts. Splitting mothership-owned
#      vs agent-owned fields is #251's job.
#
#   3. User data (gbrain-owned, on the volume)
#      `/data/.gbrain/pg/` (Postgres), `/data/AGENTS.md`, transcripts,
#      task queue, etc. The customer's work product. Survives restarts;
#      backed up per #252.
#
# Rule of thumb: `/opt/*` stays root-owned at runtime. `/data/*` is
# gbrain-owned (chowned by the entrypoint on every boot — see invariant 4
# in docs/runbooks/harness-runtime-invariants.md).

FROM oven/bun:1

RUN apt-get update && apt-get install -y \
    python3 python3-pip python3-venv git supervisor curl ca-certificates jq sudo \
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
# by the entrypoint into /data/tenant/.gbrain/pg) ever boots.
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

ARG OPENCLAW_VERSION=2026.5.22
RUN npm install -g openclaw@${OPENCLAW_VERSION} \
    && skills_dir=/usr/lib/node_modules/openclaw/skills \
    && if [ -d "$skills_dir" ]; then \
         for skill in $DESKTOP_ONLY_SKILLS; do \
           rm -rf "$skills_dir/$skill"; \
         done; \
         echo "[trim-desktop-skills] removed: $DESKTOP_ONLY_SKILLS"; \
       fi

# ── Three-user model (issue #263) ────────────────────────────────────
#
# Generic substrate (true for any harness runtime — see
# docs/runbooks/harness-runtime-invariants.md):
#
#   root      — supervisord parent + the entrypoint's chown phase.
#               Dormant after boot. Customers never reach root.
#   platform  — the mothership's identity. Sudos UP to root for
#               kernel-y things, DOWN to tenant (`sudo -u tenant …`)
#               for customer-state ops. Default identity for
#               `Harnesses.exec/2` on v2 brains.
#   tenant    — the customer playground. openclaw, postgres, gbrain,
#               and autopilot all run here via supervisord
#               `user=tenant`. Agent tool_use shells land here.
#               No sudo. Cannot escalate.
#
# Why parameterized UIDs/GIDs as ARGs:
#   * Pinned defaults at the image level so volumes are portable
#     across runtime image releases (the kernel records ownership by
#     uid number; the container resolves the name via /etc/passwd).
#   * The same defaults across runtimes (openclaw, future hermes,
#     anything else under docker/runtimes/) means a volume could in
#     principle survive a runtime swap.
#   * Operators can override at build-time for a per-tenant variant
#     without forking the user contract.
#
# Legacy `gbrain` user stays in the image as an alias (same uid as
# tenant on v2 — 1002) so any pre-cut SSH/exec session that hardcoded
# `gbrain` still lands on a real user. Removed in a follow-up PR
# after the gbrain code path is dead.
ARG PLATFORM_UID=1001
ARG PLATFORM_GID=1001
ARG TENANT_UID=1002
ARG TENANT_GID=1002

RUN groupadd -g ${PLATFORM_GID} platform \
    && useradd  -u ${PLATFORM_UID} -g ${PLATFORM_GID} -d /home/platform -s /sbin/nologin platform
RUN groupadd -g ${TENANT_GID} tenant \
    && useradd  -u ${TENANT_UID}   -g ${TENANT_GID}   -d /home/tenant   -s /bin/bash    tenant

# `gbrain` legacy alias — same numeric uid/gid as tenant so any code
# path that still hardcodes the gbrain user lands on the same files.
# `useradd -o` lets us reuse the uid; `gbrain` is in BOTH the gbrain
# group (its own, gid 1003) and the tenant group (1002) for read
# access. Removed in the follow-up cleanup PR once every brain is on
# v2 and no caller still references `gbrain`.
RUN groupadd -g 1003 gbrain \
    && useradd  -o -u ${TENANT_UID} -g gbrain -G tenant \
                -d /home/gbrain -s /bin/bash gbrain \
    && mkdir -p /home/gbrain \
    && chown gbrain:gbrain /home/gbrain

# /data layout (issue #263 — generic across runtimes):
#
#   /data            — root:root 0755 (mount root, no writes here)
#   /data/platform/  — platform:platform 0750 (mothership-owned files)
#   /data/tenant/    — tenant:tenant 0700 (everything the customer +
#                      agent can read/write)
#
# Symlinks `/home/<user> → /data/<user>` make `$HOME/.config/foo` land
# on the persistent volume automatically.
RUN install -d -o root     -g root     -m 755 /data \
    && install -d -o platform -g platform -m 750 /data/platform \
    && install -d -o tenant   -g tenant   -m 700 /data/tenant \
    && rmdir /home/platform 2>/dev/null || true \
    && rm -f /home/tenant \
    && ln -s /data/platform /home/platform \
    && ln -s /data/tenant   /home/tenant

# Sudoers: platform can become root (rare — kernel-y things) or tenant
# (common — chown a customer file, run a tenant-side migration).
# tenant cannot sudo at all. Free audit trail via /var/log/auth.log.
RUN install -d -o root -g root -m 755 /etc/sudoers.d \
    && printf 'platform ALL=(root, tenant) NOPASSWD: ALL\n' \
         > /etc/sudoers.d/platform \
    && chmod 0440 /etc/sudoers.d/platform \
    && visudo -c -f /etc/sudoers.d/platform

# Layout-version marker (read by mothership-side detection — see
# `GBrain.Machines.runtime_layout/1`). Baked into the image so the
# entrypoint doesn't have to write it. v1 brains don't have this
# file; that's how the mothership knows they're legacy.
RUN echo "v2" > /etc/gbrain-runtime-layout \
    && chmod 644 /etc/gbrain-runtime-layout

# Same signal at the image-metadata layer — readable via
# `docker inspect --format '{{ index .Config.Labels "gbrain.runtime.layout" }}'`
# without exec'ing into the container.
LABEL gbrain.runtime.layout="v2"

RUN git clone --depth 1 https://github.com/garrytan/gbrain.git /opt/gbrain \
    && cd /opt/gbrain \
    && bun install

RUN printf '#!/usr/bin/env bash\nexec bun run /opt/gbrain/src/cli.ts "$@"\n' > /usr/local/bin/gbrain \
    && chmod +x /usr/local/bin/gbrain

# /opt/gbrain stays root-owned (System tier — see header). bun install
# above ran as root, so the tree is already root:root with 755/644 perms,
# which is exactly what we want — the runtime invokes
# `bun run /opt/gbrain/src/cli.ts`, which only needs read+execute. Leaving
# it user-writable would let an LLM tool_use (or a compromised plugin)
# persist a modification to gbrain source across restarts. (Resolves #250
# regression that landed via #277 — the new chown -R tenant:tenant /opt/gbrain
# from the three-user model PR is removed here.)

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

# Plugin-allowlist wrapper (see openclaw-allowlist-add header). Tenant
# invokes via the sudoers entry. Owned root:root 755 — readable but
# only writeable by root, so the tenant can't replace it with a
# trojan binary.
COPY docker/runtimes/openclaw/openclaw-allowlist-add /usr/local/bin/openclaw-allowlist-add
RUN chmod 755 /usr/local/bin/openclaw-allowlist-add \
    && chown root:root /usr/local/bin/openclaw-allowlist-add

# Sudoers entry that permits tenant to invoke the allowlist wrapper
# without a password (and ONLY that wrapper). visudo-style format;
# `chmod 440` is required by sudo, anything else is rejected.
COPY docker/runtimes/openclaw/sudoers.d/openclaw-allowlist-add /etc/sudoers.d/openclaw-allowlist-add
RUN chmod 440 /etc/sudoers.d/openclaw-allowlist-add \
    && chown root:root /etc/sudoers.d/openclaw-allowlist-add \
    && visudo -c -f /etc/sudoers.d/openclaw-allowlist-add

# Architecture (v2, issue #263):
#   * entrypoint runs as root for the chown phase + the
#     /data/platform/brain-metadata.json write (platform-owned).
#   * Tenant-side bootstrap (postgres initdb, openclaw config) runs
#     via `runuser -u tenant` with HOME=/data/tenant.
#   * supervisord runs as root (so it can open /dev/stdout dispatchers
#     without permission gymnastics — see invariant #2 in
#     docs/runbooks/harness-runtime-invariants.md) but each [program:*]
#     block uses `user=tenant` to setuid the workload.
#   * The default $HOME=/data/tenant is set here so any tooling that
#     reads HOME at image-time defaults to the tenant volume; the
#     per-supervised-program environment override pins the same.
ENV HOME=/data/tenant
# WORKDIR cannot be /data/tenant because Fly mounts the volume at /data
# with empty contents — the image-baked /data/tenant directory is
# hidden by the mount overlay. Fly's init fails to chdir() into the
# WORKDIR before exec'ing the entrypoint, surfacing the misleading
# error "failed to spawn /usr/local/bin/entrypoint.sh: No such file or
# directory" (when really it's the WORKDIR that's missing). The
# entrypoint creates /data/tenant in its first phase. Keep WORKDIR
# inside the image-baked filesystem.
WORKDIR /

# Volume contract (issue #263 — what's load-bearing state):
#
#   | Class            | Where                           | Examples                                    |
#   |------------------|---------------------------------|---------------------------------------------|
#   | MUST persist     | /data/{platform,tenant}/        | pg data, sessions, notes, identity, tokens  |
#   | Re-derivable     | (tmpfs / re-written at boot)    | mothership.json, exec-approvals.json        |
#   | Warm cache       | (tmpfs / re-fetched on miss)    | .bun, .npm, .codex, .uv                     |
#   | Image-baked      | /opt/*, /usr/local/bin/*, /etc  | runtime code, sudoers, layout marker        |
#   | Transient        | /tmp                            | scratch                                     |
#
# Adding a new write site: declare its class above. Things in the
# MUST-persist class go under /data/{platform,tenant}/; everything
# else stays off-volume.
#
# Customer-data persistence. Declared late so the directive applies
# after the tenant user has chowned the directory above. Fly mounts a
# named volume here (`lib/gbrain/infra/adapters/fly.ex` creates one per
# tenant app); this directive is the documented intent + the safety
# net for any non-Fly `docker run` without an explicit mount.
#
# State directories the runtime writes (all under /data via HOME).
# Audited 2026-05-27 against the v2 substrate; if you add a new write
# location, update this inventory too.
#
#   /data/                           — mount root (root:root 0755)
#
#   /data/platform/                  — mothership-owned (platform:platform 0750)
#     brain-metadata.json            — self-describing: harness_id,
#                                      runtime_image_digest,
#                                      layout_version, created_at.
#                                      Written by entrypoint after the
#                                      chown phase. Load-bearing for
#                                      future portability + restore.
#
#   /data/tenant/                    — customer-owned (tenant:tenant 0700)
#     .gbrain/                       — brain
#       pg/                          — PostgreSQL 17 data directory.
#                                      Mode 0700, owned tenant:tenant.
#                                      Standard PG layout (PG_VERSION,
#                                      postgresql.conf, base/, pg_wal/,
#                                      pg_xact/, …).
#       pg/postgresql.conf.local     — single-tenant tuning override
#                                      written by the entrypoint on
#                                      first init. Sets
#                                      listen_addresses='localhost'
#                                      so gbrain connects via a
#                                      standard TCP URL.
#     .openclaw/                     — agent state
#       openclaw.json                — gateway + provider config +
#                                      plugin allow-list + MCP servers
#       openclaw.json.bak[.N]        — config rotation backups
#       openclaw.json.clobbered.<iso> — manual-edit safety copies
#       agents/main/sessions/        — chat transcripts (agent memory)
#       agents/main/agent/auth-profiles.json — provider auth
#       identity/                    — device identity
#       devices/                     — paired-devices registry
#       canvas/                      — openclaw canvas state
#       tasks/                       — task queue
#       workspace/                   — workspace metadata
#       logs/                        — gateway process logs (also stdout)
#       exec-approvals.json          — accepted exec scopes
#       update-check.json            — openclaw self-update bookkeeping
#     AGENTS.md                      — workspace bootstrap
#     bootstrap-agents-md.log        — one-shot AGENTS.md bootstrap log
#     .bun/, .npm/, .codex/          — package-manager caches. Warm-only.
#     lost+found/                    — ext4 filesystem artifact
#
# **What's NOT on the volume (image-baked, lost on rebuild):**
#
#   /opt/gbrain/                   — gbrain source + bundled skills
#   /opt/gbrain-recipes/           — hosted-mode recipes
#   /opt/openclaw-plugins/         — our HTTP plugin (notes/cron/gbrain-call)
#   /usr/local/bin/{openclaw,gbrain,gbrain-email-collector}
#   /etc/gbrain-runtime-layout     — layout version marker
#   /etc/sudoers.d/platform        — sudoers policy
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
VOLUME /data/platform
VOLUME /data/tenant

# L1 healthcheck (per docs/healthcheck.md). Probes the openclaw
# gateway's /healthz endpoint every 15s after a 30s boot grace. Three
# consecutive failures flip Docker's `.State.Health.Status` to
# "unhealthy" — mothership reads that via
# `Adapters.Docker.machine_health/2`. (Memory's gbrain runtime uses
# /health; openclaw uses /healthz — different upstreams.)
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:18789/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
