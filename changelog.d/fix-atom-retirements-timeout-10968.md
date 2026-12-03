**`gbrain repair atoms-restore` and `gbrain doctor` no longer time out on brains with thousands of retired atoms.**

### Fixed
- Replaced the doubly-nested correlated `EXISTS` replacement check and per-origin nested scans in `atomRetirementsSql` and its inlined `doctor-derived` queries with set-based materialized CTEs and single-row JSONB lookup maps so `gbrain repair atoms-restore` preview and `gbrain doctor --only atom_retirements_restorable` avoid statement timeouts even before `ANALYZE` runs, and aligned `retired_at` ordering to `COLLATE "C"` across repair and doctor (#10968, reported by @andreineacsu).
