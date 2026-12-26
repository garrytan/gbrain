**Skill suggestions pick the right skill more often: "Mirror this book" now suggests `book-mirror` first, not its follow-up `book-mirror-synthesis`.**
<!-- behavior-change: skill_suggestions_core_1_3_2 -->

GBrain's prompt hook for Claude Code, Codex and Hermes and its OpenClaw and Pi plugins now use `@gskills/core` 1.3.2 instead of 1.1.1. On GBrain's own 315 routing examples the right answer comes first in 269 instead of 257, and for a skill's own trigger phrase in 485 instead of 442 of 583.

- **Nothing to do in Claude Code, Codex and Hermes.** An existing skill index keeps working and is rebuilt once in the background. OpenClaw uses the new version shortly after its next gateway restart; run your `gbrain setup openclaw` command again as well, so the first turn after a restart gets its suggestions in time (`gbrain doctor` reminds you). The same goes for `gbrain setup pi`.
- **Fewer weak suggestions.** A suggestion far behind the best one is dropped. One matching word alone needs a strong match, so a few one-word messages such as "maintenance" now suggest nothing.
- **Shorter block text.** It now also says that a suggested skill is no permission to publish, send, pay or delete.
- **Fewer missing suggestions on a busy machine.** In Claude Code, Codex and Hermes a turn may take up to 500 ms instead of 50 ms, and the picker up to 1 second instead of 250 ms to load. A normal turn takes about 10 ms longer than before.

### For contributors
- `skill-resolver.v1` schemas: the build receipt gains `lesson_policy` and `applicability`, the turn output `vetoes`, `active_task` and `domain_abstained`, the turn input four optional fields.
