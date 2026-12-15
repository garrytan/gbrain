#!/bin/bash
# 4c probe: fresh init with an embedding key (stub transport), import, put, embed --stale; Rust against PGLite.
export PATH=/var/tmp/bun144/bun-linux-x64:$PATH
R=${REPO:-/code/garrytan/gbrain}; cd $R
A=${ADDON:-/var/tmp/c1/addon-v1b.node}
P=/var/tmp/c1/e; T=${TAG:-}
echo "HEAD $(git rev-parse HEAD)"
echo "TREE $(git rev-parse HEAD^{tree})"
echo "dirty: [$(git status --porcelain | tr '\n' ' ')]"
echo "addon sha256 $(sha256sum $A | cut -c1-64)"
for E in ${ENGINES:-pglite rust}; do
  H=$P/${T}home-$E; rm -rf "$H"; mkdir -p "$H"
  O=$P/${T}out-$E; rm -rf "$O"; mkdir -p "$O"
  run() { local name=$1; shift; env -u DATABASE_URL -u GBRAIN_DATABASE_URL -u ANTHROPIC_API_KEY OPENAI_API_KEY=test-key C1_REPO=$R C1_TRACE=${C1_TRACE:-} HOME="$H" GBRAIN_RUST_ENGINE_ADDON=$A timeout 300 bun $P/embcli.ts "$@" >"$O/$name.out" 2>"$O/$name.err" <"${STDIN:-/dev/null}"; echo "$?" >"$O/$name.rc"; echo "[$E] $name rc=$(cat $O/$name.rc) stdout=$(wc -c <$O/$name.out)B stderr=$(wc -c <$O/$name.err)B"; }
  insp() { env -u DATABASE_URL -u GBRAIN_DATABASE_URL HOME="$H" GBRAIN_RUST_ENGINE_ADDON=$A bun ${INSPECT:-/var/tmp/c1/p/inspect.ts} >"$O/$1.json" 2>"$O/$1.err"; echo "[$E] $1 rc=$?"; }
  run 01-init init --$E ${INIT_EXTRA:-} --json
  run 02-import import /var/tmp/c1/p/corpus --json
  insp 03-inspect
  printf -- '---\ntype: note\ntitle: Solar Kiosk\n---\n\nThe solar kiosk pilot sells grid storage hours to neighbors.\n' >$P/put-body.md
  STDIN=$P/put-body.md run 04-put put notes/solar-kiosk --json
  insp 05-inspect
  run 06-embed-stale embed --stale --json --yes
  insp 07-inspect
done
