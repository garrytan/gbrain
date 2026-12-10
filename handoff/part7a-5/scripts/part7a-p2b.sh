#!/usr/bin/env bash
cd /code/garrytan/gbrain
. "$(cat /var/tmp/gstack-ship-launch-file)"
export PATH="$HOME/.npm-global/bin:$PATH" GSTACK_HOST=vorflux GSTACK_PREGATE_CI_CARRY=1 GSTACK_CODEX_NO_SANDBOX=1
gstack-ship-preflight --tests-only --base master --policy-from head --allow-repo-commands --timeout 3600 --step-timeout 14400 \
  --lane "part7a=bash /var/tmp/part7a-lane.sh"
echo "PREFLIGHT_RC=$?"
