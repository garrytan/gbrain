---
important: data-loss
---
**A corrected fact stays when its page is saved, and the reply names every older wording that is still current.**

### Fixed
- When a fact was saved first and then named as the correction of another one, its page keeps a struck copy with the same words. A later save of the page that left out the current row took that copy for the answer, and the fact ended without a word. Now the save puts the fact back and says so, as it does for any fact you added. The same goes for a fact you told again with a date. Striking the fact's own row still ends it.
- `gbrain doctor` and `gbrain repair generations` now also find such a fact when it was left out of a table that kept other facts.
- One claim can be saved in several wordings. When you correct it, `remember` now names all of them that are close, not only the nearest, and a save with `replaces` names those that are left. Nothing ends that the save doesn't name.

Contributed by @DaCal90.

<!-- behavior-change: corrected_fact_stays_14928 -->
