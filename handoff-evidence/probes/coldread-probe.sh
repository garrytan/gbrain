#!/bin/bash
cd /code/garrytan/wt-privacy-writes-r8
SHA=$(git rev-parse HEAD)
WT=/var/tmp/wt-bisect
git worktree remove --force $WT >/dev/null 2>&1
git worktree add $WT $SHA >/dev/null 2>&1 || exit 125
ln -s /code/garrytan/wt-privacy-writes-r8/node_modules $WT/node_modules
cd $WT && bun test test/cold-read-module-graph.test.ts > /var/tmp/coldread-probe.log 2>&1
exit $?
