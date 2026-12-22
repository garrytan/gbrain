---
important: data-loss
---
**An Apple Contacts sync that stops partway, or a source left idle for a week, no longer loses facts, held deletions or contacts waiting for you.**

### Fixed
- When the Mac goes to sleep in the middle of a contacts pull, the next run now writes the company, job title and groups of the contacts already read, and lists the ones that match two people. Before, the saved cursor was past them and nothing said they were missing (#13336).
- The weekly checkpoint purge keeps a contacts source's held deletions, waiting identity reviews (Apple and Google Contacts) and the record of which person page holds which contact's facts for as long as the source exists.
- A contact you match to one person after it waited for you now brings its Contacts groups to the person page along with its company and job title.

To recover what an earlier version dropped, run `gbrain sync --source <id> --full` once on the Apple Contacts source.
