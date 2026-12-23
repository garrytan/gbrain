**A brain rebuilt from its files still knows which claims you didn't write yourself.**

<!-- behavior-change: claim_origin_in_facts_rows -->

### Fixed
- A claim that came from outside, or that an agent worked out, was trusted as your own note after the database was rebuilt from the Markdown files. GBrain now writes who made such a claim at the end of the row's `context` cell in `## Facts`: `origin: outside text`, `origin: agent` or `origin: user, told to an agent`. A rebuilt brain trusts the row no further than that. A note can only lower trust, so a file can't raise its own claims.
- `gbrain trust confirm f<id>` takes the note away, so a claim you confirmed is still yours after a rebuild. Accepting a contested fact does the same.

Claims saved before this release have no note and read as they did. Older versions of GBrain show the note as ordinary text in the cell.
