**Operator-authored Markdown meeting notes are no longer labelled `[quoted transcript]` in search or fenced as third-party transcripts.**

### Fixed
- Exempted verified operator-authored `meeting` Markdown notes at owner trust tier from the `[quoted transcript]` CLI prefix and `quoted: "transcript"` excerpt fence across search, query, recall, evidence delivery, page, chunk, timeline, tag, history, and think reads.
- Kept fail-closed transcript quoting and tool-call neutralization intact for connector-ingested meetings, Google Calendar events, call imports, guest or low-tier pages, inline untrusted fence blocks, and any meeting page containing speaker turns, transcript headings, or subtitle cues.

<!-- behavior-change: operator_meeting_notes_not_quoted_transcript -->
