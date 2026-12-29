---
bump: patch
---

**A promise found in mail goes to the person with that address, a tagged meeting still becomes timeline events, a corrected event is right in the day view, and `05.06.2024` is 5 June.**

<!-- behavior-change: chronicle_queue_and_event_edits_14088 -->

### Fixed
- **Promises go by address.** When gbrain finds a promise in a mail, it looks for the page with the other person's address first. Of two contacts called Alex Example, each now gets their own promises, and a stranger who signs "Robin" no longer lands on the card of the one Robin you know. A name alone still finds a page, unless two people share it: then nobody is named. Promises already filed under the wrong person don't move. (#13293)
- **A private contact's page isn't named to a remote reader** in `open_loops` and `learned`. The address from the mail is shown instead.
- **Dates written `05.06.2024`, `15.06.2024` or `15/06/2024` are read day first,** on pages and in facts tables. `05.06.2024` was filed under 6 May, and `15.06.2024` under the day of the import. `05/06/2024` still means 6 May. A page takes its right date the next time it is saved or synced after a change; `gbrain reindex-frontmatter` does it for all pages at once. Month names in other languages aren't read yet (part of #13158).
- **A fact that ends `end of 2027` holds until 31 December 2027.** It used to disappear from `recall` on 1 January. `June 2027` now means its last day too.
- On a managed brain, a saved meeting waits for the nightly run to become timeline events. A tag, a timeline entry or the nightly run's own lint fix used to drop it from that queue without a word, and its events never appeared. It now stays, with the same writer, date, retries and spending cap, and is still read once (#14088, reported and diagnosed by @DaCal90).
- `gbrain doctor` names the meetings of the last 30 days that an earlier release dropped this way, with the command that lists them. Reading them is paid, so gbrain doesn't start it on its own.
- Correcting an event page now corrects the day view: the new text, on the new day, once. Before, the day view kept the old text and the old day. For a page you already corrected, save it once more, unchanged (#11758, reported by @DenverEvolution; @Masashi-Ono0611 proposed a fix in #11765).

The date forms were reported by @DaCal90 (#13158).

Contributed by @DaCal90
