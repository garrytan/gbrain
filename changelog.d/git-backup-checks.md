---
important: security
---
**Checks before a Git push look at both sides of every merge, and the shared post-commit hook pushes only repositories you set up as a brain.**

<!-- behavior-change: shared_hook_pushes_brains_only -->

### Fixed
- Before a workspace goes to a public repository, GBrain checks that no imported chats go along. That check now also reads commits that came in through a merged branch.
- When one `core.hooksPath` serves all your repositories, the post-commit hook of `gbrain sources harden` runs in each of them. It now pushes only repositories that `gbrain sources harden` set up, also on an install without managed sources. In any other repository it pushes nothing and writes one line to the push log. Run `gbrain sources harden <source-id>` once more if you last ran it before 0.60.185.0: that older hook pushes on its own until it is replaced.
- `sync.exclude` also understands a list that isn't clean JSON: single quotes, a path added in front of or behind the list, and quoted names with commas or escaped letters. Every folder named there stays out.

Contributed by @DaCal90
