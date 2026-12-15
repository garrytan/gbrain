#!/usr/bin/env bash
# 10k research: fresh brain (ENGINE=rust|pglite); remember the verb-case facts, then forget (expire, again, unknown id), then remember the forgotten claim.
set -u
export PATH=$HOME/.bun/bin:$PATH
W=${W:-/code/garrytan/gbrain}; O=${O:?}; ENGINE=${ENGINE:?}
mkdir -p "$O"
H=$(mktemp -d /var/tmp/fprobe-$ENGINE-XXXX)
export HOME=$H GBRAIN_HOME=$H GBRAIN_RUST_ENGINE_ADDON=${ADDON:-/var/tmp/addons/gbrain_engine.d938fc48.node} GBRAIN_INIT_SKIP_FIRST_RUN=1 TMPDIR=/var/tmp
export GBRAIN_NO_UPDATE_CHECK=1 GBRAIN_DISABLE_UPDATE_CHECK=1 GBRAIN_PROBE_LOG=$O/refusals.jsonl
unset DATABASE_URL GBRAIN_DATABASE_URL OPENAI_API_KEY ANTHROPIC_API_KEY VOYAGE_API_KEY
: > "$GBRAIN_PROBE_LOG"; : > "$O/rc.txt"
cd $H
leg() { local name=$1; shift; printf '{"leg":"%s"}\n' "$name" >> "$GBRAIN_PROBE_LOG"; ( timeout 180 bun --no-env-file $W/src/cli.ts "$@" ) > "$O/$name.out" 2> "$O/$name.err"; echo "$name rc=$?" >> "$O/rc.txt"; }
id() { python3 -c "import json,sys;d=json.load(open('$O/$1.out'));print(d.get('id') or d.get('fact_id') or '')" 2>/dev/null; }
leg init init --$ENGINE --no-embedding --non-interactive --json
M=m1
leg fact1 remember "conformance $M: the protocol round-trip fact" --provenance "conformance run $M" --entity people/conformance-$M --kind fact --content-origin user_said --json
leg fact2 remember "conformance $M: expiring fact" --provenance "conformance run $M" --entity people/conformance-$M --ttl 30d --content-origin user_said --json
leg private remember "conformance $M PRIVATE-SENTINEL commitment" --provenance "conformance run $M" --entity people/conformance-$M --kind commitment --visibility private --content-origin user_said --json
F2=$(id fact2); echo "fact2=$F2" >> "$O/rc.txt"
leg forget1 forget "${F2:-0}" --reason "conformance cleanup" --json
leg forget2 forget "${F2:-0}" --json
leg forget-unknown forget 999999999 --json
leg remember-again remember "conformance $M: expiring fact" --provenance "conformance run $M" --entity people/conformance-$M --content-origin user_said --json
echo "HOME=$H" >> "$O/rc.txt"
