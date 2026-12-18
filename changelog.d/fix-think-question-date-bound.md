**`think` and `synthesize` no longer turn a date the question uses as a bound into the window they search.**

### Fixed
- Without `since`/`until`, a question that names one explicit date is searched in that date (#5086). A date after a bound word was read the same way: "since September 2026" searched only September, and "after 2026-09-15" only that day, so the answer missed the pages it asked about. A date with a bound or exclusion word before it (since, after, before, until, by, as of, except, ...) or after it (onwards, or later, to date, ...) no longer sets a window, as a range written with two dates already did not.
