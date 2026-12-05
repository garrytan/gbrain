---
kind: fix
---
Google Calendar event pages now include an event_date frontmatter field carrying the event's local calendar day from its start timestamp. Evening events in time zones behind UTC now resolve their effective date to the local day instead of the next UTC day, and existing calendar pages will re-render once on the next sync.
