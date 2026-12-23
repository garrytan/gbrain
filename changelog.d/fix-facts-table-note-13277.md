**Facts are saved, and ended facts stay ended, when you keep a line of your own inside a page's `## Facts` table.**

### Fixed
- Automatic extraction (`gbrain sweep`, `extract_facts`, session capture and commitments found in mail) adds its row after the last row of a `## Facts` table that also holds other text, and leaves every other line as it was. Before, the facts were dropped, the session was marked as read on a brain without managed writes, and a commitment was tracked without its fact. (#13277)
- A fact that ends (a closed commitment, a changed or deleted connector item, a replaced or forgotten fact) is now struck in such a table too, so the next edit or `extract_facts` run no longer brings it back. A row that took the ended fact's number in the meantime is left alone. (#13266)
- A line of your own in the table of `memory/unattributed`, the page for facts without a page of their own, no longer stops every such fact from being saved. New facts go in beside it, and forgetting, moving and linking a fact work there too. (#13031)
- When a table has a row that cannot be read, nothing is written to it, as before, and the session is now held instead of marked as read. The rest of that session waits until the page is repaired. The sweep's log and `gbrain doctor` (`memory_writeback`) name the page and the row at fault, and the model is not paid again for it. After the repair and a `gbrain sync`, the next sweep reads the rest of the session by itself, on a brain with managed writes too. `extract_facts` returns `fence_refused` with the number of pages held back. (#13277, #13339)
- A connected agent can save the rest of such a page again when it sends the `## Facts` table back as it read it. The stored table, your line included, stays as it was. A changed table is still refused, and the message now says why. (#13277)
- A session transcript that gbrain has started to read is no longer deleted 90 days after it was written while a part of it is unread. Before, a transcript whose extraction had failed five times, or that you had just retried with `gbrain sweep --retry-failed --apply`, could be deleted before it was read. `gbrain doctor` (`memory_writeback`) names each transcript that stays longer, says what it waits for, and prints the command that reads it and the one that deletes it. If you turn fact extraction off, the 90-day limit applies again to the transcripts this brain captured and started; one that another brain reads from the same folder stays. After a rollback to v0.60.882.0 or older, a session that had failed stays stopped until you run `gbrain sweep --retry-failed --apply`. (#13438)
- On a brain with managed writes, a session whose facts were refused by a page is tried again without paying the model again, for as long as the refused facts are kept (30 days by default). After that the part is read again once. (#13438)
- Accepting a proposed newer fact ends the old fact's row on the page that holds facts without a page of their own, and leaves a row alone that has since taken its number. A note you typed beside a removed take's number is no longer dropped by the next saved take. (#13031)

### Things to watch
These problems were there before and stay for now.
- When OpenClaw compacts a long conversation on a Postgres brain, gbrain reads only the first 8,000 characters of a part and marks all of it as read, so facts in the rest are missed. (#13619)
- A commitment found in mail is saved without its fact when the person's `## Facts` table has a row that cannot be read, and the job reports success. (#13337)
- On a brain with managed writes, a closed commitment or a changed connector item does not stay ended when the page's only `## Facts` table is below the timeline marker. (#13338)
- A page file saved in the instant gbrain replaces it can still be lost; commit your edits to Git to be safe. (#13494)
- Saving or replacing a fact in a table without other text still rewrites the numbers of the other rows, so `€1,200` becomes `1200` and `0.734` becomes `0.73`. An earlier commit in your brain folder's Git history has the original. (#13567)

<!-- behavior-change: started_transcripts_kept_13438 -->
