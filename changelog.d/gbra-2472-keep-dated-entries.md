---
important: data-loss
---
**Rewriting a page no longer deletes its dated entries when the text only looks as if it held the Timeline.**

<!-- behavior-change: timeline_lookalike_sections_13759 -->

### Fixed
- **An ordinary `## History` or `## Timeline` section, or an example in a code block, no longer counts as the page's Timeline** (#13759, #13658). When a rewrite of the page left the real Timeline out, `put_page`, `put_pages`, `capture` and a page upload took such a section for it, saved, and removed every dated entry. They now answer `timeline_rows_would_be_removed` and write nothing; a local `gbrain put` without `--expected-revision` keeps the entries. The same holds for a dated section the page already keeps in its text beside its Timeline. An empty `## Timeline` section, a Timeline with fewer entries and `drop_timeline: true` delete as before. Contributed by @DaCal90.
- **Entries lost this way are still in the page's history.** The version saved just before the rewrite holds them: `gbrain history <page>` lists the versions, and `gbrain revert <page> <version_id>` brings that whole version back. To keep today's text, copy the Timeline section out of that version into the page instead.
