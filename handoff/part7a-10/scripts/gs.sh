cd /code/garrytan/gbrain
export CARGO_PROFILE_DEV_DEBUG=line-tables-only
. "$(cat /var/tmp/gstack-ship-launch-file)"
export PATH="$HOME/.claude/skills/gstack/bin:$HOME/.npm-global/bin:$PATH" GSTACK_HOST=vorflux GSTACK_PREGATE_CI_CARRY=1 GSTACK_CODEX_NO_SANDBOX=1
RUN=/code/.generated_artifacts/part7a-ship-d728b0
