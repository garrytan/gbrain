---
important: data-loss
---
**An Apple Contacts sync that stops partway, or a source left idle for a week, no longer loses facts, held deletions or contacts waiting for you.**

### Fixed
- When the Mac goes to sleep in the middle of a contacts pull, the next run now writes the company, job title and groups of the contacts already read, and lists the ones that match two people. Before, the saved cursor was past them and nothing said they were missing (#13336).
- A contact deleted in Contacts takes its facts off the person page even when the sync stopped halfway through. Rows an earlier version left behind for a deleted contact come off on the next complete run.
- When one contact leaves a person page and another one matches it, the page gets the second contact's facts, whichever is read first.
- A contact you match to one person after it waited for you now brings its Contacts groups to the person page along with its company and job title, on managed brains too.
- A contact fact you replaced, withdrew or purged isn't written again while the contact still says the same, also with `--full`.
- The weekly checkpoint purge keeps a contacts source's held deletions and waiting identity reviews (Apple and Google Contacts) for as long as the source exists.
- A work you removed with `gbrain works remove` stays removed when a managed brain runs `gbrain sync --source <id> --reset-checkpoint` after a week with no sync. Before, it came back.

To recover facts an earlier version dropped, run `gbrain sync --source <id> --full` once on the Apple Contacts source. It writes the missing facts and lists the waiting contacts and held deletions again. It doesn't bring back a published work's removal: if a removed work came back, remove it again with `gbrain works remove <slug> --source <id>`.
