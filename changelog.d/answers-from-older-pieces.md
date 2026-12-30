**A forgotten fact stays out of answers, however old the part of the page is that search finds.**

### Fixed
- A page is cut into parts for search, and after a page was moved to another source, or a forgotten fact arrived from another computer through Git, such a part could still hold the fact as it was. `search`, `query`, `recall`, `get_chunks`, `search_exact`, `get_page` around a part, `think`, the contradiction check and the evidence a take is graded by now leave that row out, for the owner too. Other facts, struck rows and tables of your own stay. Pages aren't cut or embedded again.
- `gbrain pages kept restore` now waits up to 30 seconds for the page to be back, as other commands do, and follows `--wait` and `GBRAIN_WRITE_WAIT_MS`. It gave up after 5 seconds, so a very large page was reported as pending although it came back.
- Three tests no longer fail by chance on a busy machine.

Contributed by @DaCal90.
