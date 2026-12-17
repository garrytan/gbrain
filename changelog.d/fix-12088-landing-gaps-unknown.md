**A landing-gaps read that the diagnostic role may not read now reports `unknown` instead of escaping and discarding the doctor connection verdict.**

### Fixed
- `readLandingGaps` (`src/core/persistence/landing-gaps.ts`) wraps its second-stage reads (page liveness and embedding-state rows) so a permission or read error returns `{ status: 'unknown', reason }` instead of propagating to the doctor registry and `gbrain sync status`, which previously discarded the passing connection verdict; statement-deadline refusals still propagate to the registry's budget (fixes #12088).
