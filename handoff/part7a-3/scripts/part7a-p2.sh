#!/usr/bin/env bash
cd /code/garrytan/gbrain
. "$(cat /var/tmp/gstack-ship-launch-file)"
export PATH="$HOME/.npm-global/bin:$PATH" GSTACK_HOST=vorflux GSTACK_PREGATE_CI_CARRY=1 GSTACK_CODEX_NO_SANDBOX=1
RUN=/code/.generated_artifacts/part7a-ship-d728b0
gstack-ship-phase run --dir "$RUN" --phase 2 --record "$RUN/record.md" --wait-s 20000 -- \
  'gstack-ship-budget start --record /code/.generated_artifacts/part7a-ship-d728b0/record.md --mode observe --meter estimate' \
  'gstack-ship-preflight --base master --run part7a-ship-d728b0 --lane part7a=bash /var/tmp/part7a-lane.sh --policy-from head --allow-repo-commands'
