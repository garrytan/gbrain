**`gbrain search` and `gbrain query` now say when the token budget cut rows from the page you asked for.**

### Fixed
- The budget is applied after the page is cut by `--offset` and `--limit`, so a page could come back with fewer rows than asked and no notice, and the next `--offset` page started after the dropped rows, which were never shown. A partial cut now carries the existing `budget_truncated` degraded mark, which the CLI prints as a degraded-result notice, as it already did when the first row was truncated or every row was dropped.
