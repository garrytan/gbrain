**What people say late on a busy Slack day now becomes facts, and an edited or deleted message takes its old fact with it.**

### Fixed
- Slack day pages longer than 8,000 characters now have their new messages read by fact extraction. The page printed its message count near the top, so each new message looked like a rewritten page and the extractor read the same first 8,000 characters again. The count is now in the page's frontmatter only (#13176).
- New Slack messages never retire a fact, and only the new text is sent to the model (#13176).
- Editing or deleting a Slack message, or correcting a meeting, now retires every fact extracted from the old page during that sync. Before, on a managed brain (the default), a fact not filed on a page stayed in recall next to the corrected one (#13133).

### Changed
- After an edit or a deletion the whole day is read again, not only its first 8,000 characters. That is one model call per 8,000 characters and at most 16 per edited day. Until that read has run, the day has no facts. If it fails it is retried, and `gbrain doctor` names a day whose retries stopped.
- The sync output names edited pages that are not read again in full. What is not read keeps no facts.

### Known limits
- One read of new messages takes at most 8,000 characters. When a sync brings more, or a reply lands in an early thread of a long day, the newest 8,000 are read.
- A Slack day written before this release counts as edited at its first update, so it is read again once.
- An edited day over 128,000 characters is read at its start and its newest part. The middle keeps no facts until another edit makes the day short enough.
- Facts already outdated on an existing brain stay until their page is next edited upstream (#13133).
- A claim made on two days is stored once. Editing the day it was first filed under retires it even though the other day still says it (#13133).
- On an unmanaged brain a Slack day over 1 MiB still cannot be updated, so its page and its facts keep the old text. The sync reports it as failed, as before.
