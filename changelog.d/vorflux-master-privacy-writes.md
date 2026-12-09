**Remote writers can no longer use edits, appends, or a stale member snapshot to learn about or change pages they are not allowed to see.**

### Fixed
- A remote write whose caller snapshot names a member that its credential is no longer bound to is now refused with `permission_denied` (tags, edits, deletes and other page writes). An honest snapshot of the same credential still writes.
- `edit_page` from a remote writer no longer matches text inside a timeline citation of a page that writer cannot read, and a match that would span such a citation is refused as `edit_protected_span`. The hidden citation bytes stay exactly as stored, and the edit receipt never shows them.
- A section edit whose section holds a hidden citation is refused exactly like a missing section.
- On pages stored in segments, a remote edit is refused whole when the page cites a page the writer cannot read.
- `append_page` no longer confirms a guessed `expected_tail_sha256` when the tail holds a hidden citation: the refusal is `tail_changed` with `current_tail_sha256: null`, for a right or a wrong guess.
