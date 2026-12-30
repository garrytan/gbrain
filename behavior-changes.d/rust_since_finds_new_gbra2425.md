---
kind: fix
---
On the opt-in Rust engine, since and until in query, search and recall now also find pages that don't say their own date: they count by the day they were made, as on PostgreSQL and PGLite, and not by their last change. Their rows have effective_date with effective_date_source: fallback. Dates in the field created and dates written as "March 5, 2026" or 15.06.2024 count too. So the same call can find more pages than before.
