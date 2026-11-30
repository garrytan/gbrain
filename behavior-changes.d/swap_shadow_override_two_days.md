---
kind: default
---
The engine swap plan (gbrain engine swap --to rust --plan) now needs 2 days of shadowing in the evidence epoch for criterion 1, not 5, on a brain without managed storage, and this shorter minimum now lasts until the end of Dec 13, 2026 PST (2026-12-14 08:00 UTC) instead of the end of Dec 8. After that time, 14 days apply again. A brain with managed storage still needs 14 days. gbrain engine shadow status and the saved shadow report give the earlier READY date. The swap plan hash changes while the override applies. The other readiness criteria, the frozen policy hash and the evidence epoch do not change, so no shadow restarts its day count.
