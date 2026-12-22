**What people say late on a busy Slack day now becomes facts.**

### Fixed
- Slack day pages longer than 8,000 characters now have their new messages read by fact extraction. The page printed its message count near the top, so each new message looked like a rewritten page and the extractor read the same first 8,000 characters again, a paid call that found nothing new. The count is now in the page's frontmatter only (#13176).
- On a day longer than 8,000 characters, new messages and replies no longer retire the facts already found (#13176). The exception is a day with public facts that a new read would store as private: those are retired as before, and the day is read again whole.

### Changed
- When a message is edited or deleted on a day longer than 8,000 characters, the whole day is read again, not only its first 8,000 characters. That is one model call for each part of up to 8,000 characters, and at most 16 per edited day. Which old facts are retired has not changed.

### Known limits
- One read of new messages covers the first 8,000 characters from the first new line and the newest 8,000. Text between them is not read.
- A reply in an earlier thread of a long day sends the messages after it to the model again, in at most two calls.
- A day whose earlier text was not fully read, for example after a sync with `--no-extract`, is read again whole at its next message, in at most 16 calls.
- A day first imported at more than 8,000 characters is read at its start only.
- A day over 1 MiB works as before. Each update retires its facts and reads part of the day again.
- An edited day over about 128,000 characters is read at its start and its newest part.
- A Slack day written before this release counts as edited at its first update, so it is read again once.
- On a managed brain, an edited message can still leave its old fact next to the new one (#13133).
