---
bump: patch
---

**A promise found in mail goes to the person with that address, a tagged meeting still becomes timeline events, and a corrected event is right in the day view.**

<!-- behavior-change: chronicle_queue_and_event_edits_14088 -->

### Fixed
- **Promises go by address.** When gbrain finds a promise in a mail, it looks for the page with the other person's address first. Of two contacts called Alex Example, each now gets their own promises, and a stranger who signs "Robin" no longer lands on the card of the one Robin you know. A name alone still finds a page, unless two people share it: then nobody is named. Promises already filed under the wrong person don't move. (#13293)
- **A private contact's page isn't named to a remote reader** in `open_loops` and `learned`. The address from the mail is shown instead.
- On a managed brain, a saved meeting waits for the nightly run to become timeline events. A tag, a timeline entry or the nightly run's own lint fix used to drop it from that queue without a word, and its events never appeared. It now stays, with the same writer, date, retries and spending cap, and is still read once (#14088, reported and diagnosed by @DaCal90).
- `gbrain doctor` names the meetings of the last 30 days that an earlier release dropped this way, with the command that lists them. Reading them is paid, so gbrain doesn't start it on its own.
- Correcting an event page now corrects the day view: the new text, on the new day, once. Before, the day view kept the old text and the old day. For a page you already corrected, save it once more, unchanged (#11758, reported by @DenverEvolution; @Masashi-Ono0611 proposed a fix in #11765).

Contributed by @DaCal90
