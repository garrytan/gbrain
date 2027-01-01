---
important: data-loss
---
**Restoring lost facts also leaves them alone when you wrote a new facts table under the old one.**

### Fixed
- **`gbrain repair generations --since` no longer trusts the old copy when a newer table is on the page.** When a page's facts table had ended up inside a code block and you then wrote a new table outside it, the restore still took the old copy in the block at its word, so a fact you had corrected or left out came back next to the new one. Once the new table has one of the lost facts again, or had it until a later edit, the others are listed as `ambiguous` and come back only with `--include-ambiguous`. That also holds for a page that lost facts in several saves.

Contributed by @DaCal90
