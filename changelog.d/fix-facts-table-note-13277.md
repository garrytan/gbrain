**Facts are saved, and ended facts stay ended, when you keep a line of your own inside a page's `## Facts` table.**

### Fixed
- Automatic extraction (`gbrain sweep`, `extract_facts`, session capture and commitments found in mail) adds its row after the last row of a `## Facts` table that also holds other text, and leaves every other line as it was. Before, the facts were dropped, the session was marked as read on a brain without managed writes, and a commitment was tracked without its fact. (#13277)
- A fact that ends (a closed commitment, a changed or deleted connector item, a replaced or forgotten fact) is now struck in such a table too, so the next edit or `extract_facts` run no longer brings it back. (#13266)
- When a table has a row that cannot be read, nothing is written to it, as before, and the session is now held instead of marked as read. The model is not paid again for it, `gbrain doctor` reports it under `memory_writeback`, and `gbrain sweep --retry-failed --apply` reads it again once the table is repaired. `extract_facts` returns `fence_refused` with the number of pages held back.
