---
important: security
---
**What GBrain keeps of a session in which it showed you your private notes is private too.**

<!-- behavior-change: private_notes_stay_private -->

### Fixed
- Since 0.60.894.0 Claude Code and Codex get your private notes in your own sessions. The archived conversation, its imported page, the facts taken from it and what the dream cycle writes from it are now private when a private note was shown in it. A session that was shown only open notes is kept as before.
- A recent private fact comes into a prompt only when the prompt is about it.
- A terminal opened by a program GBrain doesn't know as a terminal, an editor or a login no longer counts as yours: the session starts with one line that says so, and `GBRAIN_SESSION_AGENT=owner` vouches for it.
- `include_private: false` and `gbrain config set context.private_notes off` also cover the recent facts sent beside a pack or delta.

### Known
- A search hit on an old piece of a page can still show a forgotten open fact after the page was moved between sources or a very old brain was upgraded. This was so before; private facts are not affected.

What this can't cover, such as a private page your agent opened with its own tools, stands in the [guide](docs/guides/ambient-recall.md).

Contributed by @DaCal90.
