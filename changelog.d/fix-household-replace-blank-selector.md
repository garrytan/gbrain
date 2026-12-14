---
important: data-loss
---

**`gbrain household replace` now refuses blank or empty subject selectors instead of rewriting the whole source.**

### Fixed
- `gbrain household replace` and `household_replace` now fail closed with `invalid_params` before mutating any database row or Git file when given an explicit blank, empty, or malformed selector (`--about '   '`, `--about ""`, `--role ""`, `--source ""`, empty `about` arrays, or `.md`-only selectors), while omitted `--about` still replaces the whole source as documented.
- CLI `gbrain household due`, `add`, and `mark` now reject blank scoping flags and multi-slug `due --about` lists, and `household_due` strips `.md` suffixes while rejecting blank or `.md`-only filters.
- Reported by @Masashi-Ono0611 (#11780).
