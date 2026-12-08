**Allow release stamping to update the slim OpenClaw plugin manifest in `.gstack/ship-policy.json`.**

### Fixed
- Added `plugins/gbrain-context-engine/openclaw.plugin.json` to `.gstack/ship-policy.json` `stamp_files` so `gstack-restamp --release` and the pull-request stamp-only unit-suite gate recognize the slim OpenClaw plugin manifest during release cuts.
- Added `test/ship-policy-stamp-files.test.ts` to verify every file written by `release-restamp --stamp-only` is listed in `.gstack/ship-policy.json` `stamp_files` and accepted by `scripts/ci-unit-suite-gate.ts`.
