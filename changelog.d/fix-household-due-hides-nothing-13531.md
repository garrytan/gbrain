**`gbrain household due` no longer sounds like an all-clear when a bill could not be read, and marking a bill paid twice no longer hides next month's.**

<!-- behavior-change: household_due_hides_nothing_13531 -->

### Fixed
- A household page with an unquoted date (`due: 2026-12-10`) is read. Before, gbrain refused the record and the bill never came up. Existing pages work without a change.
- `gbrain household due`, `gbrain household list` and `gbrain at-risk` say "Not an all-clear" when a record could not be read, and name the record and its fix. They also say how many items the limit left out and which filters the call was narrowed by. A bill whose `kind` is misspelled is no longer left out by `--kinds bill`.
- A second `household_mark` for the same period, for example from another adult or another agent, stays in the timeline and settles nothing more. The answer has the date it settled (`settled`) and the next open date (`next_due`). To settle a date ahead of time, pass it as `due`.
- A supply bought before its date restarts its cadence, and an appointment kept up to a week early settles its booked date. A supply without a cadence is done once bought instead of turning into an invalid record.
- `gbrain household list` lists every record when nothing is due soon.
