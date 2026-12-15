**Context assembly no longer crashes when calendar caches, heartbeat files, or prompt helpers contain non-string values.**

### Fixed
- Guarded prompt sanitization, calendar event time and attendee formatting, heartbeat and flight location resolution, checkpoint manifest sanitization, and sibling context formatting helpers so malformed objects, numbers, nulls, or circular message payloads degrade cleanly instead of throwing uncaught type errors during turn assembly.
- Structured Google Calendar event times and attendee objects now render readable sanitized summaries, dates, and display names or emails in live context instead of aborting context assembly.
- Rebuilt the bundled OpenClaw context engine plugin and added synthetic regression tests covering both legacy and tail-ephemeral assembly modes.
