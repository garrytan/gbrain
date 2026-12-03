**`gbrain repair atoms-restore` and `gbrain doctor` no longer time out on brains with thousands of retired atoms.**

### Fixed
- Rewrote `atomRetirementsSql` and its inlined `doctor-derived` queries to eliminate the doubly-nested correlated `EXISTS` replacement check and per-origin nested scans, using direct index probes for small sets and single-atom apply rechecks and set-based materialized JSONB lookup maps for large multi-source scans so `gbrain repair atoms-restore` and `gbrain doctor --only atom_retirements_restorable` stay fast before and after `ANALYZE`, and aligned `retired_at` ordering to `COLLATE "C"` across repair and doctor (#10968, reported by @andreineacsu).
