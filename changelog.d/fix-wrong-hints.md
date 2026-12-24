---
bump: patch
---

**Four hints that named the wrong command now name one that works.**

### Fixed
- After a frontmatter scan that ran out of time, `gbrain doctor --remediate` left out `--budget-ms 0` from the command it suggested, so the rerun could stop early again (#13732).
- `gbrain attribution` with several row flags promised to use the first one you named, which it doesn't. The text now says that it uses one of them (#11636).
- `gbrain sources refresh --resume` put a sentence into `next`, which is a list of commands. It now holds commands only (#8853).
- `doctor` presented a paid command as the fix for all pages in `conversation_facts_backlog`, though that command skips pages without parseable speaker turns. The message now names the free dry run first, and says that skipped pages stay in the count (#10107).

### To take advantage
- Nothing to do after upgrading.

Contributed by @Masashi-Ono0611 (#13732, #11636) and @exGeni (#10107).
