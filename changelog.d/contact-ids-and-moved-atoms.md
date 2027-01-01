---
important: security
---
**A contact keeps its page when Google gives it a new ID, and GBrain reads more ways to write a link in `derived_from`.**

### Fixed
- Google can give a contact a new ID, for example when its email address is verified. GBrain took that for a new person: the contact got a second page, and its own page went away or stayed as it was. Now it keeps its page, with the private mark and what you wrote on it, and a contact that you purged stays away.
- A link in `derived_from` also counts as its page when its letters are written with percent codes (`Perch%C3%A9%20no.md`), when it's the last of several Markdown links in an entry, when it leads into a subfolder without `./`, when the file's name has a no-break space or a sign such as ™ or №, and when it's a date or a number without quotes. So a summary of a private page stays private with these too, on every engine.
- `gbrain pages move` takes an atom or event along that names the moved page with a link or a file name (`talks/launch.md`) in `derived_from`. Before, it did only with the page's slug.

Reported by @DaCal90.
