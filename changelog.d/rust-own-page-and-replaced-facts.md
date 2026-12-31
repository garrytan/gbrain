---
important: security
---
**On the Rust engine, a contact's news goes to its private page if it has one, and Git hears when a fact was replaced.**

### Fixed
- `gbrain sync` writes what Google says about a contact on the contact's private page when the contact has more than one page of its own.
- A brain that moved to the Rust engine with an earlier version finds each contact's own page with the next `gbrain sync`, once. It names the pages where a contact's news had gone until then. What was written there stays: read it, and take out what doesn't belong there. If the contact's own page was deleted, its news goes on where it went.
- A page that somebody wrote about a contact stays when the contact is deleted at Google, also if it has the contact's news. If the contact comes back, the page gets its news again. One case is left: a page that somebody wrote after the move, and that an earlier version already gave the contact's news, still goes with the contact.
- `gbrain remember` with `replaces` kept the whole save on this machine when the new fact went to a page in a folder that `gbrain.yml` lists under `storage.db_only`, and with it every later save of the page that had the old fact. Another brain on the same repository went on giving forgotten facts of that page as current. The old fact ends in Git too now. The new one stays out of it, and so does its page's name. The answer says that the new fact is in no commit.
- This doesn't send out what an earlier version kept on this machine.

Reported by @DaCal90.
