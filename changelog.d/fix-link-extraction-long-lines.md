**Link extraction stays fast on long lines.**

### Fixed
- Reading a page's links takes time in step with the page's length. The links found are the same as before.
- If one page still takes more than a second to read in one go, link extraction stops on that page, keeps the links it already had, and goes on to the next page. The page stays marked as unfinished. `gbrain doctor` counts it, and `gbrain extract --stale` names it.
- Pages that take too long no longer stop link extraction for the other pages of their source, however many there are. A sweep skips a page that is on hold, also after a restart.
- Reading dated timeline entries and typed relation lines is just as fast on long lines.
- A dated timeline header with a tab after the hashes keeps only its own text. It used to take the text of every entry after it too.
