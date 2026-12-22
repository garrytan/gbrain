---
kind: fix
---
PGLite now binds exact YYYY-MM-DD bare date strings passed to timestamptz and timestamptz[] parameters as UTC midnight (YYYY-MM-DDT00:00:00.000Z) across unnamed and prepared queries, matching PostgreSQL for bare ISO dates across host timezones instead of shifting dates by the host timezone offset. Existing rows in pre-upgrade non-UTC PGLite brains are not migrated automatically; on west-of-UTC hosts, previously stored bare-date facts remain at their original local-midnight UTC instant, so re-observing the same dated fact can insert an additional open stint instead of matching the prior valid_from key and exact boundary-day as-of queries can miss legacy rows until those rows are normalized. Full timestamps with offsets and offsetless date-time strings are unchanged.
