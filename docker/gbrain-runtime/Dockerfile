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

RUN git clone --depth 1 https://github.com/NousResearch/hermes-agent.git /opt/hermes \
    && cd /opt/hermes \
    && uv sync

RUN mkdir -p /data && chown -R gbrain:gbrain /data /opt/gbrain /opt/hermes /home/gbrain

# Pre-built email collector — the deterministic "code for data" layer the
# email-to-brain recipe already calls for. See docker/gbrain-runtime/email-collector/README.md
# for why this ships pre-built instead of LLM-authored per install.
COPY docker/gbrain-runtime/email-collector/collector.mjs /opt/email-collector/collector.mjs
RUN chmod +x /opt/email-collector/collector.mjs \
    && printf '#!/usr/bin/env bash\nexec /usr/bin/node /opt/email-collector/collector.mjs "$@"\n' \
       > /usr/local/bin/gbrain-email-collector \
    && chmod +x /usr/local/bin/gbrain-email-collector

# Ingestion scheduling scripts: first-boot backfill + steady-state loops.
# These replace the "user sets up cron" step from Garry's upstream recipe —
# supervisord runs them, and our scripts handle backoff, jitter, idempotency,
# and SIGTERM propagation. See bin/*.sh headers for details.
COPY docker/gbrain-runtime/bin/ /opt/gbrain-runtime/bin/
RUN chmod +x /opt/gbrain-runtime/bin/*.sh

# Hosted-mode recipes — markdown files the openclaw agent reads when a user's
# message matches a recipe's `triggers:`. Discovery path is the `AGENTS.md`
# file the entrypoint writes at the workspace root, which openclaw reads as
# session context.
COPY priv/recipes /opt/gstack-recipes

COPY docker/gbrain-runtime/supervisord.conf /etc/supervisor/conf.d/services.conf
COPY docker/gbrain-runtime/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

USER gbrain
ENV HOME=/data
WORKDIR /data

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
