**Inline meeting attendee headers now work in files with Windows CRLF line endings.**

### Fixed
- Allow an optional carriage return at the end of inline `Attendees`, `Participants`, `Present`, and `Speakers` headers (both plain and bold forms) in `src/core/attendance-extraction.ts` so Windows CRLF meeting notes extract linked and plain-text attendees instead of silently dropping them (#12977). Contributed by @Masashi-Ono0611.

### Do this if you imported meeting notes with Windows line endings

Notes imported before this release are still missing their attendees. Run `gbrain repair backfill-attended` to preview the links it would add, then `gbrain repair backfill-attended --apply` to add them. It checks every meeting note, also adds other missing attendee links, and calls no model.
