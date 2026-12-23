---
important: data-loss
---
**A fact you ended stays ended when the page's `## Facts` table is below the `<!-- timeline -->` marker.**

### Fixed
- When you closed a commitment, accepted a proposal that replaces a fact, or a connected item changed, gbrain looked for the fact's row above the `<!-- timeline -->` marker only. With the table below it, the fact ended in the database but its row stayed active in the page, so the fact came back the next time gbrain read the page. The row is now ended on either side of the marker. Undoing a proposal brings it back there too. (#13338)
- A fact that already came back this way is active again and stays so. For a closed commitment, `gbrain doctor` lists it and `gbrain repair loop-facts` ends it after you agree. Contributed by @DaCal90.
