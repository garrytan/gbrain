---
bump: patch
---

**Remove the forced 10-improvement quota from cross-modal eval prompts so judges report zero, one, or several genuine findings without padding.**

### Fixed

- Removed the hardcoded `list exactly 10 specific, actionable improvements` instruction and `"1. ..." ... "10. ..."` array template from `buildPrompt()` in `src/core/cross-modal-eval/runner.ts`, clarifying that `"improvements"` is a JSON array of zero or more concrete strings while preserving blocking score and evidence rules.
- Updated `skills/skillify/SKILL.md` cycle guidance to apply concrete verified improvements (if any) instead of assuming ten improvements per pass, and regenerated `skills/skills.lock.json` and `skills/skills.lock.history.json`.
- Updated the malformed-JSON nuclear fallback in `src/core/eval-shared/json-repair.ts` to preserve unnumbered improvement strings and explicit empty `"improvements": []` arrays instead of requiring numbered prefixes or inserting a placeholder string.
- Added unit and end-to-end CLI tests verifying that zero, one, and several findings parse, validate, aggregate, and render cleanly with blocking evidence intact.
