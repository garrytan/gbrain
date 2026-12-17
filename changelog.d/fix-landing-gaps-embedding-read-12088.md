**A landing-gaps check whose page or embedding read is refused now reports `unknown` instead of discarding the passing doctor connection verdict.**

### Fixed
- Guard the second-stage page liveness and embedding-state reads in `readLandingGaps` (`src/core/persistence/landing-gaps.ts`) so non-deadline read or permission errors return an `unknown` status with a reason instead of escaping to `gbrain doctor` and `gbrain sync status`, while preserving statement-deadline, read-deadline, abort, and engine capability refusal propagation (#12088).
