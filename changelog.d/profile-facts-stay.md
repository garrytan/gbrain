---
important: data-loss
---
**What you told GBrain about yourself stays in your profile: an allergy, a hard limit or a size no longer drops out of it.**

### Fixed
- **A long history hid your profile.** `gbrain profile` and your agents read the newest 1,000 facts about you and only then picked the profile ones. An allergy saved before those was left out, and `gbrain profile export --into` refused every time. Now only profile facts count towards the limit, and preferences count on their own.
- **A second page with your email emptied your profile.** When another folder also had a page about you, GBrain moved your profile to your member page and stopped reading the first one. It now reads the facts that `remember` saved with a facet, and those you wrote yourself, from each page that has your email. A newer size takes the place of one on another of those pages. It reads none in a guest source, and none that another writer put in the text of such a page or of one merged into yours.
- **A second allergy, limit or weekly time could replace the first.** This happened at save time, when an agent had saved both as its own conclusion and they sounded alike. Search also marked the page of the older one as outdated. Both stay now; `replaces` still ends the one you name, and a new size still replaces one of the same day.
- **After `gbrain dedupe auto --apply`, `recall` left out the facts of the page that was merged.** `recall`, `entity`, `context_pack` and search now show the facts of both pages. `gbrain dedupe undo` separates them again. A `merged_into` in your own notes does the same; one an agent wrote over MCP only redirects the name.

**Do you get back what was missing?** Yes for the long history, the second page and the merged page: those facts were never deleted, and they show again as soon as you upgrade. A limit or allergy that the nightly `consolidate` ended before 0.60.894.0 comes back with `gbrain repair generations --kind consolidation --mode restore`.

Contributed by @DaCal90.
