---
important: regression
---
**Adding an owner-only source no longer makes ordinary pages disappear from compiled context or Claude Code prompts.**

### Fixed
- `gbrain compile-context` and the Claude Code prompt hook can again include eligible pages even after an owner-only source has been removed. Private pages and pages derived from owner-only data stay out. Reported by @thebergerking91 in #11633, with a proposed fix from @Masashi-Ono0611 in #11641.
