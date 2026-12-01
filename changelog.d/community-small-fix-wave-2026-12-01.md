**Five small community-reported bugs are fixed, and the OpenClaw and Claude Desktop guides are updated.**

### Fixed
- Conversation archive now surfaces Hermes store-read failures such as the 512 MiB cap error in archive run errors instead of reporting no readable sessions (#10820).
- `find_pages` now rejects explicit blank `type` or `types` selectors such as `types: ['']` and `type: ''` with `invalid_params` instead of silently searching every page type (#10825).
- The `synthesize_people` cycle phase now loads `pricing.overrides` once before its candidate loop and passes those overrides when estimating and settling chat calls, so custom priced models no longer stop with `no_pricing` (#10839).
- The `subagent_health` doctor check now returns its pre-v0.41 skip only when `minion_lease_pressure_log` is missing (SQLSTATE `42P01`) and warns on transient query failures instead of reporting healthy (#10824).
- The `person_title_duplicates` doctor check now warns with unknown-health details when its 200-page scan cap is reached with zero pairs found instead of reporting healthy (#10826).
- Documented nested OpenClaw workspace setup for Retrieval Reflex (including the `skills.load.extraDirs` rule) and same-machine macOS/PGLite Claude Desktop setup with the shared local HTTP thin-client bridge (#9510).
