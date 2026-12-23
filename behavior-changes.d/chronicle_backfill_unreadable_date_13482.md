---
kind: fix
---
gbrain chronicle-backfill now refuses a --since or --dated-since it can't read, or that is blank, before it queues anything, also in a dry run, and shows a date that works. Before, --dated-since "last week", an impossible date such as 2026-13-45, or a blank value from an unset script variable selected every page, and --yes queued them all for paid extraction. Both flags take a day (2026-03-01), a time (2026-03-01T12:00:00Z) or an age (7d); other spellings such as "March 1, 2026" are refused, so change them in scripts.
