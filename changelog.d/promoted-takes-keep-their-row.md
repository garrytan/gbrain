---
important: data-loss
---
**A take GBrain once made from your facts stays when the page's takes section doesn't list it, and a take added later no longer overwrites it.**

<!-- behavior-change: promoted_takes_keep_their_row -->

### Fixed
- Until the last release a nightly step made takes from your facts and stored them in the database only, not in the page's `## Takes` section. `gbrain takes rebuild`, `gbrain extract takes` and saving the page read the missing row as a removal and deleted such a take, or overwrote it when a row of the section had its number (#13212, #13283). It now stays. A section row with its number is stored as the page says, and the older take moves to the next free number with its grade, its citations and the facts it came from.
- `gbrain think --take`, `gbrain takes extract --from-pages` and `gbrain takes supersede` on a brain without managed writes could give a new take that same number and replace the older one's text (#12365). Both are kept now.
- A take the section did list is still removed when you take its row out.
- An upgrade stopped while it changed the width of the take vectors (schema migrations 142 and 144) keeps the old column, index and vectors. A brain an older release left without the column or its index is completed by the next `gbrain apply-migrations --yes`; every take is kept, and `gbrain takes embed` makes the missing vectors again (#12857).
