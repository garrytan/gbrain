<!-- public-surface: no-behavior-change: reverts unreleased #11305 to restore the prior tools-json golden and green master while #11305 regenerates its OpenClaw bundle -->
**Reverted #11305 (`bb0f99b1`) while its OpenClaw context-engine bundle regenerates on top of #11333.**

### Fixed
- Reverted `bb0f99b1` so `master` passes OpenClaw plugin and generated-artifact freshness checks cleanly until #11305 re-lands with a freshly generated bundle.
