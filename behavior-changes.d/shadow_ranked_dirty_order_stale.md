---
kind: fix
---
Rust engine shadow mode: a private ranked read (searchVector) whose rows only changed order while a relation was dirty is now set aside as stale with reason relation_dirty. Before, it was held as an unexplained difference for 7 days and kept swap readiness criterion 3 failed. It still leaves the privacy check open, so criterion 6 stays open while it is inside the 7-day window. The shadow comparator version moves to 7, so a running shadow starts a new evidence epoch: rows booked under version 6 stop counting at once, and the minimum shadow days and read counts start again.
