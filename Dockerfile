# syntax=docker/dockerfile:1
# check=error=true

# This Dockerfile is designed for production (Fly.io), not development.
# Fly builds and deploys it via `fly deploy` / `bin/deploy-staging`.
# Build locally for debugging:
#   docker build -t garryslist .
#   docker run -d -p 80:80 -e RAILS_MASTER_KEY=<value from config/master.key> --name garryslist garryslist

# For a containerized dev environment, see Dev Containers: https://guides.rubyonrails.org/getting_started_with_devcontainer.html

# Build architecture (parallel stages + BuildKit cache mounts for fast deploys):
#
#   base ──► build-base (adds build tools)
#               │
#        ┌──────┴──────┐
#        │              │
#    gems (cached)  node (cached)     ◄── run in parallel
#        │              │
#        └──────┬───────┘
#               │
#            build
#               │
#               ├─ COPY --from=gems
#               ├─ COPY --from=node
#               ├─ COPY . (code)
#               ├─ npm run build
#               ├─ bootsnap app/lib/
#               └─ assets:precompile (cached tmp/)
#               │
#            final

# Make sure RUBY_VERSION matches the Ruby version in .ruby-version
ARG RUBY_VERSION=3.4.8
FROM docker.io/library/ruby:$RUBY_VERSION-slim AS base

# Rails app lives here
WORKDIR /rails

# Install base packages (including PostGIS client for spatial queries, ffmpeg for video transcription, imagemagick for Active Storage variants, procps for ps command, screen for terminal multiplexing, python3/pip for yt-dlp)
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y curl libjemalloc2 libvips postgresql-client libproj-dev proj-bin ffmpeg imagemagick libwebp-dev procps screen libidn12 python3-pip && \
    pip3 install --break-system-packages yt-dlp && \
    ln -s /usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2 /usr/local/lib/libjemalloc.so && \
    rm -rf /var/lib/apt/lists /var/cache/apt/archives

# Set production environment variables and enable jemalloc for reduced memory usage and latency.
ENV RAILS_ENV="production" \
    BUNDLE_DEPLOYMENT="1" \
    BUNDLE_PATH="/usr/local/bundle" \
    BUNDLE_WITHOUT="development" \
    LD_PRELOAD="/usr/local/lib/libjemalloc.so"

# ── Build base: all build tools (shared by gems + node stages) ──────────────
FROM base AS build-base

RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential git libpq-dev libyaml-dev pkg-config nodejs npm libidn-dev && \
    rm -rf /var/lib/apt/lists /var/cache/apt/archives

# ── Gems stage (runs in parallel with node) ─────────────────────────────────
FROM build-base AS gems

COPY Gemfile Gemfile.lock ./
RUN --mount=type=cache,target=/usr/local/bundle/cache \
    bundle install && \
    rm -rf ~/.bundle/ "${BUNDLE_PATH}"/ruby/*/bundler/gems/*/.git && \
    # -j 1 disable parallel compilation to avoid a QEMU bug: https://github.com/rails/bootsnap/issues/495
    bundle exec bootsnap precompile -j 1 --gemfile

# ── Node stage (runs in parallel with gems) ─────────────────────────────────
FROM build-base AS node

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci

# ── Build stage: combine deps + compile assets ─────────────────────────────
FROM build-base AS build

# Pull in pre-built gems and node_modules from parallel stages
COPY --from=gems "${BUNDLE_PATH}" "${BUNDLE_PATH}"
COPY --from=node /rails/node_modules /rails/node_modules

# Copy application code
COPY . .

# Build React components
RUN npm run build

# Precompile bootsnap for app code (gem bootsnap already done in gems stage)
# -j 1 disable parallel compilation to avoid a QEMU bug: https://github.com/rails/bootsnap/issues/495
RUN bundle exec bootsnap precompile -j 1 app/ lib/

# Precompiling assets for production without requiring secret RAILS_MASTER_KEY
RUN --mount=type=cache,target=/rails/tmp/cache \
    SECRET_KEY_BASE_DUMMY=1 ./bin/rails assets:precompile

# ── Final stage for app image ───────────────────────────────────────────────
FROM base

# Run and own only the runtime files as a non-root user for security
RUN groupadd --system --gid 1000 rails && \
    useradd rails --uid 1000 --gid 1000 --create-home --shell /bin/bash
USER 1000:1000

# Copy built artifacts: gems, application
COPY --chown=rails:rails --from=build "${BUNDLE_PATH}" "${BUNDLE_PATH}"
COPY --chown=rails:rails --from=build /rails /rails

# Entrypoint prepares the database.
ENTRYPOINT ["/rails/bin/docker-entrypoint"]

# Start server via Falcon by default, this can be overwritten at runtime
EXPOSE 3000
CMD ["bundle", "exec", "falcon", "serve", "-b", "http://0.0.0.0:3000"]
