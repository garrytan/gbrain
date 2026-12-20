---
bump: patch
---

### Fixed

- Hardened continuity action admission and admin defaults by scoping owner deny checks across combined, intent-kind, and channel classes, auto-invalidating never-dispatched approved intents on claim invariant failures to prevent effect-slot wedging, defaulting omitted HTTP admin `owner_id` values to the configured `access.owner_member` identity, and enforcing lease-epoch, claim-attempt, and stale claim-token guards when settling `uncertain_reconciling` intents.
