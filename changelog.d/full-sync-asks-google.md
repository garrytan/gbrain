---
important: data-loss
---
**`gbrain sync --full` no longer deletes the pages of emails and events that Google still has.**

### Fixed
- **An empty or cut-off list from Google takes no page with it.** `gbrain sync --source <id> --full` took every page whose email thread or event was missing from Google's list. That list can come back empty or too short, and then the pages of mail and events that still exist went too. Google is now asked for each missing one alone, and a page goes only when its thread is gone or has nothing left but trash, spam and drafts, or when its event is gone or cancelled. What the list left out stays, and the run says how many there were and ends as `partial`.
- **A sign-in for another Google account removes no email page.** When a `--full` sync finds none of its threads in the mailbox, it checks whose mailbox that is first.
- **`gbrain waiting` forgets an email thread that is gone.** The entry stayed when a `--full` sync took the thread's page. It closes with the page now, and the next `--full` sync also closes entries that an earlier one left behind.

Contributed by @DaCal90
