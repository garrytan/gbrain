---
important: data-loss
---
**Enrichment leaves existing pages intact when the model stops early and lets the next run retry them.**

### Fixed
- `gbrain enrich` and the `enrich_thin` cycle phase now reject replies that stop due to output limits, refusals, content filters, or other non-final stop reasons instead of overwriting the page or marking it complete. Reported by @DaCal90 in #11574 with a proposed fix by @Masashi-Ono0611 in #11605.
- `gbrain enrich` now preserves per-page failure counts and the first failure reason when a later page hits the run budget cap, and `enrich_thin` reports a warning status whenever any page fails.
