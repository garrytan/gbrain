---
kind: fix
---
Recall reads with no time window (bare recall, recall --grep, the one-word text fallback, and the recall operation with no filter) now start from the earliest valid_from that remember accepts (0001-01-01) instead of the Unix epoch. Facts whose event time is before 1970 are returned again, in the same newest-first order. Reads with an explicit since window keep their bound.
