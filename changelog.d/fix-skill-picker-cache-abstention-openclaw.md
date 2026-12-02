**The opt-in skill picker now caches full catalogs up to 500 skills, skips cache writes on dynamic shortlists, abstains more cleanly on casual turns, and runs as an opt-in option inside the OpenClaw plugin.**

### Changed
- Raised the skill picker full-catalog threshold (`PICKER_FULL_CATALOG_MAX`) from 300 to 500 skills so mid-sized catalogs up to 500 skills keep a stable prompt prefix for provider prompt caching instead of dropping to dynamic per-turn shortlists.
- Bumped `PICKER_PROMPT_VERSION` to 2 with explicit abstention guidance for casual banter, acknowledgements, reactions, and stray-keyword matches while preserving recall on short task commands.
- Expanded `isAcknowledgement` in the skill resolver to cover common short conversational reactions and two-to-three-part acknowledgement phrases (such as "ok got it" or "haha nice") while continuing to pass through slash commands, explicit skill selectors, and questions.
- Updated `gbrain-skill-resolver` OpenClaw plugin code to version 15 with opt-in `skills.resolver.router` support (strictly off by default). When turned on in `config.json`, the plugin extends its turn deadline by `router_timeout_ms` plus 100 ms, forwards only allowlisted provider credentials to the worker thread, logs picker outcomes on OpenClaw turn lines, and falls back fail-open to lexical matching on timeout or error while keeping setup self-tests lexical.

### Fixed
- Omitted Anthropic `cache_control` on dynamic skill-picker shortlists above 500 skills and removed the 1.25x cache-write surcharge from dynamic shortlist spend reservations so uncacheable per-turn shortlists do not pay extra cache-write fees.
- Hardened `parsePickerReply` to extract valid JSON objects from fenced replies or responses with trailing brace-containing prose and to treat explicit empty-selection or "none" replies as clean abstentions instead of `parse_failed` fallbacks.
