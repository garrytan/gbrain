#!/usr/bin/env bash
# Tenant container entrypoint. Idempotent: running an already-initialized
# brain container must be a no-op.
set -euo pipefail

mkdir -p "$HOME/.gbrain"

if [ ! -f "$HOME/.gbrain/brain.pglite" ]; then
  echo "[entrypoint] initializing brain (pglite) at $HOME/.gbrain/brain.pglite"
  gbrain init --pglite
else
  echo "[entrypoint] brain already initialized"
fi

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/services.conf
