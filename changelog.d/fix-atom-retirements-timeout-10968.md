**`gbrain repair atoms-restore` and `gbrain doctor` no longer time out on brains with thousands of retired atoms.**

### Fixed
- Replaced the doubly-nested correlated `EXISTS` replacement check and per-origin nested scan in `atomRetirementsSql` and its inlined `doctor-derived` queries with set-based CTEs and materialized JSONB lookup maps so `gbrain repair atoms-restore` preview and `gbrain doctor --only atom_retirements_restorable` finish in milliseconds instead of hitting the statement timeout (#10968, reported by @andreineacsu).
