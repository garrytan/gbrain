**Recognized routed CLI verb aliases in command-surface verification and extended PR checks to validate `changelog.d` fragments before release folding.**

### Fixed
- Exported `ROUTE_COMMAND_ALIASES` from `src/cli/command-route.ts` and included those aliases (along with `gbrain ask` and `gbrain version`) in `liveCliVerbs()` so `gbrain published-works` and future routed aliases pass CLI-surface and changelog validation without drift.
- Extended `test/remediation-command-resolution.test.ts` to scan unreleased `changelog.d` fragments with the same validator used for `CHANGELOG.md` and to catch short bogus verbs while skipping version banners, surfacing invalid CLI references during PR CI before release cutting.
