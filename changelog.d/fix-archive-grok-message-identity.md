**The conversation archive keeps adding to a Grok session after its first run, and keeps a reply given twice.**

### Fixed
- Grok records no time per message, so its messages carry the session's start time (the last one its last-active time, and a session that is still running the log file's time). The archive identified a message by its role, time and text, so those ids changed as a Grok session grew: the next run took the day for a reset, kept the page as first written and never added the rest of the session. Two replies with the same text in one session ("yes") shared one id, and the second was dropped from the page. A Grok message is now identified by its place among the session's messages. A day archived before this release is compared once by its message count, then by the new ids.
