---
important: data-loss
---
**Rewriting a page no longer deletes its dated entries when the text only looks as if it held the Timeline.**

<!-- behavior-change: timeline_lookalike_sections_13759 -->

### Fixed
- **An ordinary `## History` or `## Timeline` section, or an example in a code block, no longer counts as the page's Timeline** (#13759, #13658). When a rewrite of the page left the real Timeline out, `put_page`, `put_pages`, `capture` and a page upload took such a section for it, saved, and removed every dated entry. They now answer `timeline_rows_would_be_removed` and write nothing; a local `gbrain put --force` keeps the entries, while one with `--expected-revision` deletes them and says so, as before. The same holds for a dated section from the page's own text, also renamed, split or corrected, and for a new `## History` section beside the Timeline: both stay in the text. An empty `## Timeline` section, a Timeline with fewer entries and `drop_timeline: true` delete as before. Contributed by @DaCal90.
- **Entries lost this way are still in the page's history.** The version saved just before the rewrite holds them: `gbrain history <page>` lists the versions, and `gbrain revert <page> <version_id> --expected-revision <revision>` brings that whole version back (`gbrain get <page> --json` shows the revision). To keep today's text, take the Timeline section from `gbrain history <page> --include-body --json` and save it with the page instead.
