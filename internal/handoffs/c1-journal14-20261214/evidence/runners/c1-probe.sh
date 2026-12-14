#!/usr/bin/env bash
# C1 path probe on a fresh Rust brain: CLI legs, then MCP legs. Logs every engine_capability_missing construction.
set -u
export PATH=$HOME/.bun/bin:$PATH
W=${W:-/var/tmp/j14/wt-probe}
O=${O:?}
mkdir -p "$O"
H=$(mktemp -d /var/tmp/c1probe-home-XXXX)
export HOME=$H GBRAIN_HOME=$H GBRAIN_RUST_ENGINE_ADDON=${ADDON:-/var/tmp/addons/gbrain_engine.d938fc48.node} GBRAIN_INIT_SKIP_FIRST_RUN=1 TMPDIR=/var/tmp
export GBRAIN_PROBE_LOG=$O/refusals.jsonl GBRAIN_NO_UPDATE_CHECK=1 GBRAIN_DISABLE_UPDATE_CHECK=1
unset DATABASE_URL GBRAIN_DATABASE_URL OPENAI_API_KEY ANTHROPIC_API_KEY VOYAGE_API_KEY
: > "$GBRAIN_PROBE_LOG"
D=$H/notes; mkdir -p $D/people $D/concepts
printf -- '---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\nAlice works at [[concepts/widget-co]] on search quality.\n' > $D/people/alice-example.md
printf -- '---\ntitle: Widget Co\ntype: concept\n---\n# Widget Co\n\nWidget Co builds memory tools. See [[people/alice-example]].\n' > $D/concepts/widget-co.md
printf -- '---\ntitle: Search notes\n---\n# Search notes\n\nHybrid search mixes keyword and vector ranking.\n' > $D/search-notes.md
cd $H
leg() { local name=$1; shift; echo "### $name" >> "$GBRAIN_PROBE_LOG.legs"; printf '{"leg":"%s"}\n' "$name" >> "$GBRAIN_PROBE_LOG"; ( timeout 180 bun --no-env-file $W/src/cli.ts "$@" ) > "$O/$name.out" 2> "$O/$name.err"; echo "$name rc=$?" >> "$O/rc.txt"; }
: > "$O/rc.txt"
leg init init --rust --no-embedding --non-interactive --json
leg import import $D --no-embed --json
leg search search "keyword ranking" --json
leg query query "what does widget co build" --json
leg get get people/alice-example
leg remember remember "Alice prefers short reports" --entity people/alice-example --content-origin user_said --provenance "probe" --json
leg recall recall people/alice-example --json
leg recall-question recall --question "what does alice prefer" --json
printf '{"leg":"mcp"}\n' >> "$GBRAIN_PROBE_LOG"
( cd $W && timeout 240 bun $W/c1-probe-mcp.ts ) > "$O/mcp.out" 2> "$O/mcp.err"; echo "mcp rc=$?" >> "$O/rc.txt"
echo "HOME=$H" >> "$O/rc.txt"
