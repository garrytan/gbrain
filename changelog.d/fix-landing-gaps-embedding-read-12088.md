**A landing-gaps check whose page, binding, receipt, or embedding read is refused now reports `unknown` instead of discarding the passing doctor connection verdict.**

### Fixed
- Guard the binding, receipt, page liveness, and embedding-state reads in `readLandingGaps` (`src/core/persistence/landing-gaps.ts`) and the top-level DB reads in `sync_landing_gaps` (`src/commands/doctor/checks/landing-gaps.ts`) so non-budget read, permission, or server statement-timeout errors return a redacted `unknown` verdict instead of escaping to `gbrain doctor` and `gbrain sync status`, while preserving active doctor deadline, caller request-abort, and engine capability refusal propagation (#12088).
