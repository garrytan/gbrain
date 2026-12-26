---
bump: patch
---

**A new install now sends anonymous usage counts, after showing a notice. Nothing changes for anyone who already has gbrain.**

### Changed
- The first setup for a user who never had gbrain ends with a notice that says what is counted and how to turn it off. There is no install id, and the first counts go out a day later at the earliest.
- In Europe, with no usable time zone, and on cloud machines, gbrain asks instead and sends nothing without a yes.
- Off stays off. Upgrades, restored brains, joined databases, CI, `DO_NOT_TRACK=1` and `GBRAIN_TELEMETRY=off` never turn it on.
- Turn it off with `gbrain telemetry off`. See exactly what is sent with `gbrain telemetry show`.

<!-- behavior-change: usage_counts_new_installs -->
<!-- readme-edit: the privacy section said telemetry is opt-in -->
