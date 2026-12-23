**Two notes sent on the same day no longer end up on one page.**

### Fixed
- A note sent to `POST /ingest` or picked up by an ingestion source without a page name gets a name made from its text. That name was so short that two different notes from the same day could get the same one, and the second replaced the first without a message. By our calculation that happens on about 3% of days with 1,000 such notes. The name now uses 16 characters of the note's hash instead of 6, so each note keeps its own page. `gbrain capture` was not affected.

**After you upgrade,** pages that already exist keep their names. If a note was replaced this way, its text is still in that page's saved versions. `gbrain history <slug> --include-body` shows it, so you can save it as its own page.
