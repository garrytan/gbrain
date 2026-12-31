---
important: security
---
**A contact you purged stays out of the brain, and what Google says about a private contact stays on its private page.**

### Fixed
- `gbrain sync` writes a contact's changes only to the contact's own page, and pages you wrote yourself stay as they are. The same holds on the Rust engine after a move, and after the way back.
- A page you wrote yourself about a contact stays when Google deletes the contact.
- This doesn't take away what an earlier version has already written on a page.

Reported by @DaCal90.
