---
important: security
---
**A contact you purged stays out of the brain, and what Google says about a private contact stays on its private page.**

### Fixed
- When a contact from Google has a page of its own, `gbrain sync` writes its changes only there, and a page you wrote yourself about the contact stays as it is, also when Google deletes the contact. The same holds on the Rust engine after a move, and after the way back.
- If your page is the only one with the contact's ID, it still gets the contact's changes, and after that it goes when Google deletes the contact. Apple Contacts works as before.
- One case is left: with managed writes off, on a brain from before 0.60.139.0, a page of yours that was imported from a file can still go when Google deletes the contact.
- This doesn't take away what an earlier version has already written on a page.

Reported by @DaCal90.
