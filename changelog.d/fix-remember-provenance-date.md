**`remember` dates a fact by the day its provenance states.**

### Fixed
- A fact saved with no `valid_from` but with one day in `provenance` ("Slack #launch 2026-03-02") was stored with an unknown date, so `recall --since` left it out and ranking treated it as true from the day it was saved. It now takes that day, in the facts row and in the page's facts table. A stated `valid_from` still wins. Provenance with no day, several different days or a coming day changes nothing, and saving the same claim again under another day is still a duplicate.
<!-- behavior-change: remember_provenance_date -->
