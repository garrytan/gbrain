**The opt-in skill picker recovers recall on short and group-chat requests with prompt v3, and catalogs over 200 skills now get the 100 ms warm deadline plus OpenClaw resolve timing splits and boot warm-up.**

### Changed
- Bumped `PICKER_PROMPT_VERSION` from 2 to 3 and recalibrated `pickerPrompt()` to lead with positive routing for terse commands, bare entity or topic lookups, and direct or group requests while abstaining only on pure acknowledgments, greetings, reactions, casual remarks with no ask, and pure general-knowledge or text-rewording turns.
- Lowered `LARGE_CATALOG_SKILLS` from 500 to 200 so catalogs with more than 200 skills automatically receive the 100 ms warm deadline (`LARGE_CATALOG_DEADLINE_MS`) across the hook lane, OpenClaw plugin, Pi extension, and doctor reporting.
- Updated `gbrain-skill-resolver` OpenClaw plugin code to version 16 with warm catalog handles (`openCatalog`), non-blocking background boot warm-up of active catalogs on plugin registration with bounded error handling, and per-turn resolve timing splits (`worker_wait_ms`, `rank_ms`, and `cold`) in `skill-index/logs/openclaw-<date>.jsonl`.

### Fixed
- Hardened `parsePickerReply()` to recognize clean conversational abstentions (such as replies starting with "No skill" or "None of the skills" that contain no JSON brackets and mention no known skill id) and fenced replies with trailing punctuation as abstentions instead of `parse_failed` fallbacks, while keeping malformed JSON and skill-mentioning text strict.
