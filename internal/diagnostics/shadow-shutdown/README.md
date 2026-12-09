# Local shutdown trace patch

This branch preserves diagnostic source, not an enabled product change. No PR is open.

`tracing.patch` records the env-gated observation-only diff against `2096784d57ba125ac8f1410edd73acf48d630140`. It is not applied to this branch. The companion helper and SDK preload are preserved beside it. The original experiment placed the helper at the import path shown in the patch and used the preload for SDK escalation observations.

The switch is `LOCAL_11227_TRACE_DIR`. Observation stays off when the switch is absent. A later change must adapt, review and test these probes against current master before enabling them. No deadlines, protocol acknowledgements or production behavior changes are proposed here.

The patch observes reserved captures, actual sent-line hashes, child receipt, abandonment, attach waits, supervisor drainage, and signal/exit boundaries. Raw payloads and credentials are not part of this archive.
