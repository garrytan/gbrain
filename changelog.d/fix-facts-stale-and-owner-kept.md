---
important: data-loss
---
**Saving a whole page no longer drops facts you added to it, and no longer keeps automatic facts from text that is gone.**

### Fixed
- A `put_page`, `put_pages` or `capture` that brings its own `## Facts` table keeps the facts someone added with `remember` or in the page's file when the writer had not seen them. They go back into the table, and `facts_kept` in the reply names each one with its `forget` command. A caller that may not read a kept fact is told only that something was kept.
- If kept facts can't be written into the sent table because it has text between its rows, the save is refused with `invalid_fence` and changes nothing.
- A page saved again without a `## Facts` table drops the automatic facts whose text is gone. They used to stay active and return to the page at the next extraction, beside the new values. New line breaks, list marks, bold or links around the same words drop nothing. A fact that was ever more trusted than the writer stays.
- An unchanged page saved again over a remote connection keeps the facts everyone can see when the page also holds a private one. They used to be dropped.
- To remove an added fact for certain, use `gbrain forget <id>` or delete its row in the page's file. A save that removes the only row its writer did not write brings that row back, with the notice.

<!-- behavior-change: page_save_keeps_added_facts -->
