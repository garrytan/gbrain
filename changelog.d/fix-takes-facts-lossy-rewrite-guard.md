---
important: data-loss
---
<!-- behavior-change: takes_facts_lossy_rewrite_refusal_13031 -->
**Fail closed on takes-fence and facts-fence rewrites that would silently drop non-canonical content.**

### Fixed
- Added location-only `rewriteWarnings` detection in `parseTakesFence` and `parseFactsFence` for non-table prose lines inside fences, non-canonical or extra takes header columns, non-empty trailing cells, unrecognized takes quality values, and non-canonical numeric values (stopping `parseFloatCell` from truncating comma-formatted numbers like `1,200` to `1`). Contributed by @DaCal90 (#13031).
- Preserved resolution columns in `renderTakesFence` whenever any resolution field (`resolvedQuality`, `resolvedAt`, `resolvedEvidence`, `resolvedValue`, `resolvedUnit`, or `resolvedBy`) is set, instead of dropping all resolution columns when `resolvedQuality` is omitted.
- Guarded takes-fence and facts-fence rewriters (`assertFenceRoundTrips`, `replaceFence`, `assertFenceRewritable`, `factsFenceEditor`, `strikeFactRowInPage`, `restoreHiddenFactRows`, `dream consolidate`, withdrawal overlays, and fence repair planners) to refuse lossy rewrites with actionable manual-edit guidance without leaking fence text.
- Updated `purge-overlay` so purging rows inside a lossy facts or takes fence surgically removes or reserves only the purged lines while preserving surviving rows, custom columns, notes, and comma-formatted values byte-for-byte.
