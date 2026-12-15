#!/usr/bin/env bash
# #11727 repro: a fresh brain (ENGINE=rust|pglite), one page with a takes fence, then `gbrain tag`.
set -u
export PATH=$HOME/.bun/bin:$PATH
W=${W:-/code/garrytan/gbrain}; O=${O:?}; ENGINE=${ENGINE:?}
mkdir -p "$O"
H=$(mktemp -d /var/tmp/tagprobe-$ENGINE-XXXX)
export HOME=$H GBRAIN_HOME=$H GBRAIN_RUST_ENGINE_ADDON=${ADDON:-/var/tmp/addons/gbrain_engine.d938fc48.node} GBRAIN_INIT_SKIP_FIRST_RUN=1 TMPDIR=/var/tmp
export GBRAIN_NO_UPDATE_CHECK=1 GBRAIN_DISABLE_UPDATE_CHECK=1
unset DATABASE_URL GBRAIN_DATABASE_URL OPENAI_API_KEY ANTHROPIC_API_KEY VOYAGE_API_KEY
cd $H
leg() { local name=$1; shift; [ -n "${GBRAIN_PROBE_LOG:-}" ] && printf "{\"leg\":\"%s\"}\n" "$name" >> "$GBRAIN_PROBE_LOG"; ( timeout 180 bun --no-env-file $W/src/cli.ts "$@" ) > "$O/$name.out" 2> "$O/$name.err" < "${STDIN:-/dev/null}"; echo "$name rc=$?" >> "$O/rc.txt"; }
: > "$O/rc.txt"
export GBRAIN_PROBE_LOG=$O/refusals.jsonl; : > $GBRAIN_PROBE_LOG
leg init init --$ENGINE --no-embedding --non-interactive --json
printf -- '---\ntitle: Example plan\ntype: project\n---\nThe widget-co renewal plan.\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | The renewal closes this quarter | bet | brain | 0.6 | 2026-07 | manual |\n<!--- gbrain:takes:end -->\n' > $H/page.md
STDIN=$H/page.md leg put put projects/example
leg tag tag projects/example follow-up
leg tags tags projects/example
leg get get projects/example
echo "HOME=$H" >> "$O/rc.txt"
