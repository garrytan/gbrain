---
bump: patch
important: data-loss
---

**Rewrite colliding incoming superseded-by references when restoring privacy-hidden fact rows.**

### Fixed
- Rewrote incoming `superseded by #N` references in `restoreHiddenFactRows` to the newly assigned row number whenever an incoming fact row collides with a privacy-hidden or held row and is renumbered, matching `parseSupersededByFromContext` semantics and preserving genuinely pre-existing stored links by `(rowNum, claim)` identity (#13068, contributed by @alanshurafa).
