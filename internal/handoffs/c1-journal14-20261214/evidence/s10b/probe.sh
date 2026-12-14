#!/usr/bin/env bash
# 10b probes on a fresh `init --rust` brain at journal head (wt-probe = 0b5be4633c + opError refusal log).
set -u
export PATH=$HOME/.bun/bin:$PATH
W=/var/tmp/j14/wt-probe; O=${O:?}; mkdir -p "$O"
H=$(mktemp -d /var/tmp/p10b-home-XXXX)
export HOME=$H GBRAIN_HOME=$H GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.d938fc48.node GBRAIN_INIT_SKIP_FIRST_RUN=1 TMPDIR=/var/tmp
export GBRAIN_PROBE_LOG=$O/refusals.jsonl GBRAIN_NO_UPDATE_CHECK=1 GBRAIN_DISABLE_UPDATE_CHECK=1
unset DATABASE_URL GBRAIN_DATABASE_URL OPENAI_API_KEY ANTHROPIC_API_KEY VOYAGE_API_KEY
: > "$GBRAIN_PROBE_LOG"; : > "$O/rc.txt"
D=$H/notes; mkdir -p $D/people $D/concepts $D/stubs
printf -- '---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\nAlice works at [[concepts/widget-co]] on search quality.\n' > $D/people/alice-example.md
printf -- '---\ntitle: Widget Co\ntype: concept\n---\n# Widget Co\n\nWidget Co builds memory tools. See [[people/alice-example]].\n' > $D/concepts/widget-co.md
printf -- '---\ntitle: Ranking notes\ncontent_flag:\n  reason: unsafe_instructions\n  detail: probe flag\n---\n# Ranking notes\n\nHybrid ranking mixes keyword and vector ranking scores.\n' > $D/concepts/ranking-notes.md
printf -- '---\ntitle: Ranking stub\nprovenance: auto-extracted\nstatus: unverified\n---\n# Ranking stub\n\nRanking stub page about ranking signals and ranking.\n' > $D/stubs/ranking-stub.md
cd $H
leg() { local name=$1; shift; printf '{"leg":"%s"}\n' "$name" >> "$GBRAIN_PROBE_LOG"; ( timeout 180 bun --no-env-file $W/src/cli.ts "$@" ) > "$O/$name.out" 2> "$O/$name.err"; echo "$name rc=$? :: $*" >> "$O/rc.txt"; }
mcp() { local name=$1 member=$2 calls=$3; ( cd $W && PROBE_MEMBER=$member PROBE_CALLS=$calls timeout 300 bun /var/tmp/j14/probe10b/mcp.ts ) > "$O/$name.out" 2> "$O/$name.err"; echo "$name rc=$? member=$member" >> "$O/rc.txt"; }
leg init init --rust --no-embedding --non-interactive --json
leg import import $D --no-embed --json
leg remember-1 remember "Alice prefers green tea" --entity people/alice-example --content-origin user_said --provenance "probe 10b" --json
leg remember-dup remember "Alice prefers green tea" --entity concepts/widget-co --content-origin user_said --provenance "probe 10b" --json
mcp mcp-unbound "" '[["remember",{"fact":"Alice prefers green tea","entity":"concepts/ranking-notes","provenance":"probe 10b mcp","content_origin":"user_said"}],["recall",{"question":"what does alice prefer"}],["search",{"query":"ranking"}]]'
leg member-add access member add m1 --name "Member One" --json
mcp mcp-m1 m1 '[["recall",{"question":"what does alice prefer"}],["search",{"query":"ranking"}],["remember",{"fact":"Alice prefers green tea","entity":"people/alice-example","provenance":"probe 10b m1","content_origin":"user_said"}]]'
leg search-as-m1 search "ranking" --as m1 --json
echo "HOME=$H" >> "$O/rc.txt"
