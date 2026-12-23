---
important: data-loss
---
**An Apple Contacts sync that stops partway, or a source left idle for a week, no longer loses facts, held deletions or contacts waiting for you.**

### Fixed
- Each run now works out the company, job title and groups on your person pages from one complete read of Contacts, so a pull that stopped halfway (the Mac went to sleep) is made good by the next run. Before, the saved cursor was past those contacts and nothing said their facts were missing (#13336).
- A contact deleted in Contacts takes its facts off the person page even when the sync stopped halfway through. Rows an earlier version left behind for a deleted contact come off on the next complete run.
- When one contact leaves a person page and another one matches it, the page gets the second contact's facts, whichever is read first.
- A contact you match to one person after it waited for you now brings its Contacts groups to the person page along with its company and job title, on managed brains too.
- A contact that waited for you under an earlier version, and that you settled just before upgrading, gets its facts on the first sync. `--full` also writes back facts an earlier version took off a page itself.
- If the contacts or your country code setting can't be read, that run changes no person page. Before, an unreadable setting was taken as country code 1.
- A contact fact you replaced, withdrew or purged isn't written again while the contact still says the same, also with `--full`, when the person page is renamed, or when the person stops matching the contact for a while.
- A contact you linked to a person by hand no longer stops every Apple Contacts sync with an error when its email or phone matches two people, and it isn't listed as waiting for you (#13739, reported by @ReeceHarding).
- The weekly checkpoint purge keeps a contacts source's held deletions and waiting identity reviews (Apple and Google Contacts) for as long as the source exists.
- A work you removed with `gbrain works remove` stays removed when a managed brain runs `gbrain sync --source <id> --reset-checkpoint` after a week with no sync. Before, it came back.

### Changed
- A company, job title or group name that holds an `@` or seven or more digits, such as "Class 20261222", no longer goes on a person page, because it could be an address or a phone number. It stays on your private contact page.
- When reading every contact takes longer than 5 seconds, the next full reads are spaced further apart, and `gbrain doctor` shows the time and when the next one is due. How long it takes wasn't measured on a real Mac.

To recover facts an earlier version dropped, run `gbrain sync --source <id> --full` once on the Apple Contacts source. It writes the missing facts and lists the waiting contacts and held deletions again. It doesn't bring back a published work's removal: if a removed work came back, remove it again with `gbrain works remove <slug> --source <id>`.
