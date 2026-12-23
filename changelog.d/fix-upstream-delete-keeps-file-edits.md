---
important: data-loss
---
**Your notes in a Google or GitHub page's file stay on disk when the item is deleted online.**

### Fixed
- On a brain without managed writes, a contact, event, mail thread or issue that was deleted at Google or GitHub took its page's file with it, even when you had added notes that were nowhere else. The page still leaves the brain, but such a file now stays, and the sync names it. A file nobody edited is removed as before, also when gbrain itself added a fact to it. Brains with managed writes behave as before. One limit is left: notes that a command read from the file into the brain, such as `gbrain import` or `gbrain reindex --markdown --repo`, look like the sync's own text, so that file is still deleted. (#13395)
- If a deleted item comes back and its kept file is still there, the sync leaves the file alone and says to move or delete it first.

Contributed by @DaCal90
