---
important: data-loss
---
**`gbrain household replace` now rejects blank or empty `--about` subject selectors instead of rewriting every household record in the source.**

### Fixed
- Fails closed with `invalid_params` and zero database or git mutations when `household_replace` receives an explicit empty, whitespace-only, or `.md`-only `about` selector via CLI or tool calls, while preserving whole-source replacement when `--about` is omitted. Reported by @Masashi-Ono0611 (#11780).
- Rejects blank `--about` and `--handled-by` selectors in `household due` and blank `about` entries in `household add` instead of silently dropping them to unscoped reads or writes.
