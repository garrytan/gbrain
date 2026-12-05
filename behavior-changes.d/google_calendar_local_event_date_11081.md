---
kind: fix
---
Google Calendar event pages now include an event_date frontmatter field carrying the event's local calendar day from its start timestamp. Evening events in time zones behind UTC now resolve their effective date to the local day instead of the next UTC day. Unchanged existing calendar pages re-render when an event updates upstream or on a full sync (--full) within the configured sync window.
