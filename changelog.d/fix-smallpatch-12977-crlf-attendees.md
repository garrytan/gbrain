**Inline meeting attendee headers now work in files with Windows CRLF line endings.**

### Fixed
- Allow an optional carriage return at the end of inline `Attendees`, `Participants`, `Present`, and `Speakers` headers (both plain and bold forms) in `src/core/attendance-extraction.ts` so Windows CRLF meeting notes extract linked and plain-text attendees instead of silently dropping them.
