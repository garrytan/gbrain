#!/bin/bash
# Probe: which C1 verbs reach the three item-3 sites on a fresh `init --rust` brain (carry + uncommitted probes).
cd /code/c1-scratch
export PATH=/var/tmp/bun144/bun-linux-x64:$PATH
H=/var/tmp/c1/d/probe-home
rm -rf "$H" /var/tmp/c1/d/probe.log /var/tmp/c1/d/probe-src; mkdir -p "$H" /var/tmp/c1/d/probe-src/people
cat > /var/tmp/c1/d/probe-src/people/alice-example.md <<'EOF'
---
title: Alice Example
type: person
---
Alice Example works at Acme Example.

## Timeline
- 2026-01-02: Joined Acme Example.
EOF
G() { env -u DATABASE_URL -u GBRAIN_DATABASE_URL GBRAIN_HOME="$H" GBRAIN_RUST_ENGINE_ADDON=/var/tmp/c1/addon-merged3.node GBRAIN_NO_ONBOARD_NUDGE=1 timeout 200 bun src/cli.ts "$@"; }
step() { local name=$1; shift; echo "== $name" >> /var/tmp/c1/d/probe.log; echo "=== $name"; G "$@" > /var/tmp/c1/d/probe-$name.out 2>&1; echo "rc=$?"; grep -m3 -iE "capability|refus|executeRaw|error" /var/tmp/c1/d/probe-$name.out | cut -c1-240; }
step init init --rust --no-embedding
printf -- '---\ntitle: Bob Example\ntype: person\n---\nBob Example is a founder.\n' > /var/tmp/c1/d/bob.md
step put put people/bob-example --file /var/tmp/c1/d/bob.md
step remember remember "Bob Example likes sailing" --entity people/bob-example --content-origin user_said --provenance probe
step timeline_add timeline-add people/bob-example 2026-02-03 "Started a company"
step import import /var/tmp/c1/d/probe-src --no-embed
mkdir -p /var/tmp/c1/d/probe-src2 && git -C /var/tmp/c1/d/probe-src2 init -q && printf -- "---\ntitle: Carol Example\ntype: note\n---\nA note.\n" > /var/tmp/c1/d/probe-src2/carol.md && git -C /var/tmp/c1/d/probe-src2 add -A && git -C /var/tmp/c1/d/probe-src2 -c user.email=p@e -c user.name=p commit -qm init
step sources_add sources add probe2 --path /var/tmp/c1/d/probe-src2 --no-federated
step sync2 sync --source probe2
step sync sync
step extract_facts extract facts --source db --source-id default
step sweep sweep --once
step config_audience config get brain.audience
step doctor doctor --json
echo "---- probe.log"; cat /var/tmp/c1/d/probe.log | cut -c1-400
