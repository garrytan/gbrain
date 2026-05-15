# Memory runtime: a single tenant's hosted gbrain instance.
#
# Two processes per container — Postgres + `gbrain serve --http`.
# Postgres is required because gbrain's HTTP/OAuth surface
# (oauth-provider.ts) talks to the postgres.js connection populated
# only by the postgres engine; PGLite is a CLI-mode engine. Both the
# Postgres data dir and the markdown live under /data so a single
# volume snapshot is a complete backup.
#
# Re-build with:
#   mix gbrain.runtime.build gbrain
# That tags `gbrain-runtime-gbrain:dev` (and the legacy
# `gbrain-runtime:dev`, which is harmless here — the Memory adapter
# uses the agent-namespaced tag).

FROM pgvector/pgvector:pg16

# Bun + tooling. unzip is required by Bun's installer; gosu lets the
# entrypoint stay PID-1 long enough to chown the volume, then drop to
# the unprivileged user. supervisor manages postgres + gbrain serve.
RUN apt-get update && apt-get install -y \
    git curl ca-certificates jq tini supervisor unzip gosu \
    && rm -rf /var/lib/apt/lists/*

ENV BUN_INSTALL=/usr/local
RUN curl -fsSL https://bun.sh/install | bash

# Pin upstream gbrain to a known SHA so image rebuilds are
# reproducible. Bump in a focused commit to advertise the upgrade
# (and so we can roll it back).
#
# TEMPORARY — sourcing from bradgessler/gbrain instead of
# garrytan/gbrain until the legacy SSE MCP transport PR
# (feat/legacy-sse-mcp-transport) merges upstream. The SSE transport
# is required for openclaw harnesses (and any other MCP client
# pinned to the older SSEClientTransport) to consume a hosted brain
# over HTTP. Switch back to garrytan/gbrain + bump SHA once the PR
# lands. See docs/brain-failure-modes.md (MCP section) for the
# failure shape this unblocks.
ARG GBRAIN_REPO=https://github.com/bradgessler/gbrain.git
ARG GBRAIN_SHA=b8e43d2ad8027aed45b54d86afefbaa327ce8595
RUN git clone "${GBRAIN_REPO}" /opt/gbrain \
    && git -C /opt/gbrain checkout ${GBRAIN_SHA} \
    && cd /opt/gbrain \
    && bun install --production

# `gbrain` shim. Upstream's bin field points at src/cli.ts which Bun
# can run directly; the wrapper exists so `gbrain` works regardless of
# how Bun was installed (global vs local).
RUN printf '#!/usr/bin/env bash\nexec bun run /opt/gbrain/src/cli.ts "$@"\n' \
    > /usr/local/bin/gbrain \
    && chmod +x /usr/local/bin/gbrain

# `gbrain` runtime user. Owns /data and runs both Postgres and the
# serve process. We accept a single uid here for simplicity — Postgres
# refuses to run as root, gbrain inherits the same uid via supervisord.
RUN useradd --uid 70 --user-group --create-home --home-dir /home/gbrain --shell /bin/bash gbrain

# /data is the volume mount point. Postgres data dir + gbrain markdown
# both live under here so a volume snapshot is a complete backup.
RUN mkdir -p /data && chown -R gbrain:gbrain /data /opt/gbrain /home/gbrain

ENV HOME=/data
ENV GBRAIN_HOME=/data
WORKDIR /data

# Customer-data persistence. The Postgres data dir AND the gbrain
# markdown both live under /data so a single volume snapshot is a
# complete backup. Documented intent at Dockerfile-read time; the
# Fly adapter explicitly creates a named volume regardless.
VOLUME /data

COPY docker/runtimes/gbrain/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/runtimes/gbrain/supervisord.conf /etc/supervisor/conf.d/services.conf
RUN chmod +x /usr/local/bin/entrypoint.sh

# Same in-container port the openclaw runtime uses, so the Docker
# adapter's hardcoded gateway-port mapping just works without
# adapter-side branching. Mothership reaches us at the host-mapped
# port; external traffic goes through the proxy plug.
EXPOSE 18789

# L1 healthcheck (per docs/healthcheck.md). Probes the workload's
# /health endpoint every 15s after a 30s boot grace. Three consecutive
# failures flip Docker's `.State.Health.Status` to "unhealthy" — the
# mothership reads that via `Adapters.Docker.machine_health/2`. curl
# is installed above; if you remove it, this check stops working.
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:18789/health || exit 1

# tini reaps zombies and forwards signals. supervisord-as-root opens
# /dev/stdout for child-program log dispatchers without permission
# gymnastics; per-program `user=gbrain` setuids each workload.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
