**When `add_link` replaces a date it already had, its reply says which one.**

### Fixed
- On a brain with managed writes, a later `valid_from` for a period that is still open replaced the stored start, and the reply said only `ok`. The reply now names the replaced date (`replaced_dates`, and in `message`), so the caller can put it back with another `add_link`. Reported by @DaCal90 in #13059.
