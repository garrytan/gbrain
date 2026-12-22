---
important: data-loss
---
**An Apple Contacts sync that stops partway, or a source left idle for a week, no longer loses facts, held deletions or contacts waiting for you.**

### Fixed
- When the Mac goes to sleep in the middle of a contacts pull, the next run now writes the company, job title and groups of the contacts already read, and lists the ones that match two people. Before, the saved cursor was past them and nothing said they were missing (#13336).
- A contact deleted in Contacts takes its facts off the person page even when the sync stopped halfway through. Before, they could stay there for good.
- When one contact leaves a person page and another one matches it in the same run, the page gets the second contact's facts whichever is read first.
- A contact you match to one person after it waited for you now brings its Contacts groups to the person page along with its company and job title.
- The weekly checkpoint purge keeps a contacts source's held deletions, waiting identity reviews (Apple and Google Contacts) and the record of which person page holds which contact's facts for as long as the source exists.
- A work you removed with `gbrain works remove` stays removed when a managed brain runs `gbrain sync --source <id> --reset-checkpoint` after a week with no sync. Before, it came back.

To recover what an earlier version dropped, run `gbrain sync --source <id> --full` once on the Apple Contacts source. It writes the missing facts and lists the waiting contacts and held deletions again. It does not take facts off a person page when their contact was already deleted; withdraw those with `gbrain forget <fact-id>`. Remove a published work that came back with `gbrain works remove <slug> --source <id>`.
