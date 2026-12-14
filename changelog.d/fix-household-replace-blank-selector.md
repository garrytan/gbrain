---
important: data-loss
---
- Fixed `gbrain household replace` and `household_replace` silently rewriting every household record in the source or pinning records when given a blank or empty subject selector, role, or source (`--about '   '`, `--about ""`, `--role ""`, `--source ""`, `about: []`, or `about: [".md"]`). Explicit blank, empty, or malformed selectors now fail closed with `invalid_params` before mutating any database row or Git file, while omitted `--about` still replaces the whole source as documented. CLI `gbrain household due`, `add`, and `mark` also reject blank scoping flags and multi-slug `due --about` lists, and `household_due` normalizes `.md` suffixes while rejecting whitespace or `.md`-only filters. Reported by @Masashi-Ono0611 (#11780).
