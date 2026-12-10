#!/bin/bash
cd /code/garrytan/wt-privacy-writes-r8
SHA=$(git rev-parse HEAD)
WT=/var/tmp/wt-bisect
git worktree remove --force $WT >/dev/null 2>&1
git worktree add $WT $SHA >/dev/null 2>&1 || exit 125
ln -s /code/garrytan/wt-privacy-writes-r8/node_modules $WT/node_modules
cd $WT
bun -e "
try { await import('./src/core/ops/pages.ts'); } catch (e) { process.exit(2); }
const keys = Object.keys(require.cache).filter(f => f.includes('/src/core/'));
process.exit(keys.includes('/src/core/persistence/journal.ts') ? 1 : 0);
" >/dev/null 2>&1
exit $?
