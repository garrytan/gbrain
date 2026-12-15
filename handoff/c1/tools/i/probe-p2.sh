#!/bin/bash
# 3c(b) C1-path CLI probe (EMBER-c1-145 item 2): fresh init, import, search, query, get, remember, recall; Rust against PGLite.
export PATH=/var/tmp/bun144/bun-linux-x64:$PATH
cd ${REPO:-/var/tmp/c1/wt-p8}
A=${ADDON:-/var/tmp/c1/addon-p8.node}
P=/var/tmp/c1/p; Q=/var/tmp/c1/i; T=${TAG:-p8}
echo "HEAD $(git rev-parse HEAD)"
echo "TREE $(git rev-parse HEAD^{tree})"
echo "dirty: [$(git status --porcelain | tr '\n' ' ')]"
echo "addon sha256 $(sha256sum $A | cut -c1-64)"
for E in ${ENGINES:-pglite rust}; do
  H=$Q/$T-home-$E; rm -rf "$H"; mkdir -p "$H"
  O=$Q/$T-out-$E; rm -rf "$O"; mkdir -p "$O"
  run() { local name=$1; shift; env -u DATABASE_URL -u GBRAIN_DATABASE_URL -u OPENAI_API_KEY -u ANTHROPIC_API_KEY HOME="$H" GBRAIN_RUST_ENGINE_ADDON=$A bun src/cli.ts "$@" >"$O/$name.out" 2>"$O/$name.err"; echo "$?" >"$O/$name.rc"; echo "[$E] $name rc=$(cat $O/$name.rc) stdout=$(wc -c <$O/$name.out)B stderr=$(wc -c <$O/$name.err)B"; }
  run 01-init init --$E ${INIT_EXTRA:-} --no-embedding --json
  run 02-import import $P/corpus --no-embed --json
  env -u DATABASE_URL -u GBRAIN_DATABASE_URL HOME="$H" GBRAIN_RUST_ENGINE_ADDON=$A bun ${INSPECT:-$Q/inspect-p8.ts} >"$O/03-inspect-after-import.json" 2>"$O/03-inspect.err"; echo "[$E] inspect-after-import rc=$?"
  run 04-search search "grid storage" --json
  run 05-search-text search "battery pilot"
  run 06-query query "who invests in grid storage" --json
  run 07-get get companies/acme-example
  run 08-get-long get notes/long-field-notes
  run 09-remember remember "Charlie Example prefers term sheets under ten pages" --entity people/charlie-example --content-origin user_said --provenance "probe 3c(b)" --json
  run 10-recall recall "term sheets" --json
  run 11-recall-entity recall "Charlie Example" --json
  env -u DATABASE_URL -u GBRAIN_DATABASE_URL HOME="$H" GBRAIN_RUST_ENGINE_ADDON=$A bun ${INSPECT:-$Q/inspect-p8.ts} >"$O/12-inspect-after-remember.json" 2>"$O/12-inspect.err"; echo "[$E] inspect-after-remember rc=$?"
  run 13-doctor doctor --json
  run 14-drain-dry projections drain --dry-run --json
done
