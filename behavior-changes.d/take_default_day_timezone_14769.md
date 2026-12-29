---
kind: fix
---
A take saved or resolved without a date now gets today's date in the brain's own timezone (`brain.timezone`) instead of the UTC date, so one saved shortly after midnight is no longer dated the day before. A date you give is stored as given, and a brain without a timezone keeps the UTC day. Dates that are already stored do not change.
