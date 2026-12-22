**Everything said on a busy Slack day can become a fact, and the start of the day is no longer sent to the model at every sync.**

### Fixed
- Slack day pages longer than 8,000 characters now have their new messages read by fact extraction. The page printed its message count near the top, so each new message looked like a rewritten page and the extractor read the same first 8,000 characters again. The count is now in the page's frontmatter only (#13176).
- When messages are only added to a Slack day longer than one extraction reads, the facts already taken from it stay. An edited or deleted message still retires them, and the day is then read again from its start (#13176).
