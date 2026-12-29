---
important: regression
---
**A fact you forgot no longer comes back in a search answer, and a restored backup doesn't bring back the program you check spending with.**

### Fixed
- `search`, `query` and `recall` show a page's text without the facts that were forgotten or purged, also when they answer with a whole section or page. Some answers still showed such a fact on the page where it was saved.
- `gbrain backup restore` leaves out `spend.hook`, the program that checks spending, like every other setting that starts a program or sends text somewhere. The restore names it, with the command that sets it again.

Contributed by @DaCal90.
