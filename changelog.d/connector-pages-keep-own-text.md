---
important: data-loss
---
**What you write on a Slack, meeting, iMessage, Apple Contacts or GitHub page stays when the source changes.**

<!-- behavior-change: connector_pages_keep_own_text_13306 -->

### Fixed
- A sync that wrote such a page again threw away the text you or your agent had added to it. The text now moves, word for word, to a section "Notes added to this page" at the end of the page, as Google pages already do. Edit or delete it there. (#13306)
- When a contact in Apple Contacts gets another name, your notes, facts, tags and timeline entries go along to the page with the new name. Before, they stayed on the hidden old page.
- Your notes on a Slack, iMessage or meeting page are not read as something the last speaker said.
- Notes that a sync removed before this version do not come back by themselves: `gbrain history <slug> --include-body` shows the version that still has them.

Contributed by @DaCal90 (#13306).
