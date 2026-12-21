**`remember` now refuses a claim the facts table cannot read back as written (a literal `<br>`, or a claim wrapped in `~~`), instead of saving a fact that doubles on the next page edit.**

### Fixed
- A remembered claim with a literal `<br>` was read back from the Facts table as a line break, and `~~x~~` as a struck row. The next ordinary page edit then indexed the re-read row as a new fact and left the original active on a row number the table does not have, so recall returned the claim twice. `remember` (and every other new-row fence writer) now runs the same read-back check fence adoption uses and refuses with `invalid_params`, reason `claim_unrenderable`, before anything is written.
