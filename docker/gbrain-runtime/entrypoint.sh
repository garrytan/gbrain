#!/usr/bin/env bash
# Tenant container entrypoint. Idempotent: running an already-initialized
# brain container must be a no-op.
set -euo pipefail

command -v openclaw >/dev/null || { echo "[entrypoint] FATAL: openclaw missing from image" >&2; exit 1; }
command -v gbrain >/dev/null || { echo "[entrypoint] FATAL: gbrain missing from image" >&2; exit 1; }

mkdir -p "$HOME/.gbrain"

if [ ! -f "$HOME/.gbrain/brain.pglite" ]; then
  echo "[entrypoint] initializing brain (pglite) at $HOME/.gbrain/brain.pglite"
  gbrain init --pglite
else
  echo "[entrypoint] brain already initialized"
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

openclaw config set agents.defaults.model anthropic/claude-sonnet-4-5 \
  || echo "[entrypoint] WARNING: openclaw config set agents.defaults.model failed" >&2
openclaw config set gateway.mode local \
  || echo "[entrypoint] WARNING: openclaw config set gateway.mode failed" >&2
openclaw mcp set gbrain '{"command":"gbrain","args":["serve"]}' \
  || echo "[entrypoint] WARNING: openclaw mcp set gbrain failed" >&2

# Hosted-recipe discovery. openclaw reads AGENTS.md from the workspace root
# into session context on every chat turn, so a short index here is what
# tells the agent "hosted-mode recipes live in /opt/gstack-recipes — read
# the file whose `triggers:` match the user's message, then follow it."
# Always rewrite so newly-shipped recipes show up after an image rebuild.
if [ -d /opt/gstack-recipes ]; then
  {
    echo "# Agent instructions (hosted-mode tenant)"
    echo ""
    echo "This is a gstack-hosted tenant container. The user is chatting with"
    echo "you through a Phoenix LiveView; they cannot access the CLI."
    echo ""
    echo "## Hosted recipes"
    echo ""
    echo "Recipes at \`/opt/gstack-recipes/\` are pre-packaged workflows the"
    echo "platform ships. When the user's message matches a recipe's"
    echo "\`triggers:\` list (YAML frontmatter at the top of each file),"
    echo "**read that file first and follow its installer instructions.** Do"
    echo "not reinvent a workflow when a recipe covers it."
    echo ""
    echo "Installed recipes:"
    for f in /opt/gstack-recipes/*.md; do
      [ -f "$f" ] || continue
      id=$(grep -m1 '^id:' "$f" | sed 's/^id:[[:space:]]*//' | tr -d '"')
      desc=$(grep -m1 '^description:' "$f" | sed 's/^description:[[:space:]]*//' | tr -d '"')
      echo ""
      echo "- **\`$f\`** — id: \`$id\`"
      [ -n "$desc" ] && echo "  $desc"
    done
    echo ""
    echo "## Writing to the brain"
    echo ""
    echo "The \`gbrain\` MCP server is connected. Use \`gbrain__put_page\`,"
    echo "\`gbrain__get_page\`, and \`gbrain__query\` for anything that should"
    echo "persist across sessions. Findings pages go under \`findings/\`,"
    echo "canonical rollups under \`trackers/\`."
  } > "$HOME/AGENTS.md"
  echo "[entrypoint] wrote AGENTS.md ($(wc -l < "$HOME/AGENTS.md") lines, $(ls /opt/gstack-recipes/*.md 2>/dev/null | wc -l | tr -d ' ') recipes)"
fi

# First-boot email ingestion runs in the BACKGROUND so we don't block the
# container's health check on a 3-month Gmail backfill. The user sees
# "brain is ready" within seconds; the backfill fills in behind the scenes.
# boot-ingestion.sh is idempotent (marker file), so it's a no-op on restart.
if command -v gbrain-email-collector >/dev/null 2>&1; then
  nohup /opt/gbrain-runtime/bin/boot-ingestion.sh >> /data/boot-ingestion.log 2>&1 &
  echo "[entrypoint] spawned boot-ingestion.sh (pid=$!) — logs at /data/boot-ingestion.log"
else
  echo "[entrypoint] WARNING: gbrain-email-collector not installed — ingestion disabled" >&2
fi

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/services.conf
