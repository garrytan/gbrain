---
important: security
---
**When a Slack channel, a meeting source, a calendar event or a mail sender becomes private, its pages are hidden completely in that same sync.**

### Fixed
- Pages of a source that turned private leave remote search, page reads, lists, links and recalled facts before any file is touched, and importing the earlier file again leaves them private.
- A comment you add in the header of a connector page's file counts as an edit. The file is left alone, the sync names it, and the rest of the source keeps syncing. Before, the next update removed the comment.
- On a managed brain, an edited file of an old meeting keeps only that page waiting when the meeting source becomes private.
- Slack, meetings and iMessage syncs now print why an item failed.

### Changed
- A page that still states a fact from a private source, such as a person's page, stays hidden from everyone but the owner until the fact is taken out. Its text and file stay as they are. If its file has an edit of its own, the page stays hidden until you bring that edit into the brain or undo it. After the next sync everyone can read the page again, without the fact. Facts saved from the page in the meantime, and pages made from it, may stay private. An export writes the page as private. If you rename the page, it stays hidden. If you save its text as a new page, that page follows at the next sync.
- `gbrain doctor` counts those facts and pages under `connector_held_items` and says what to do.
