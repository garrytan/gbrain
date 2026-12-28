**Ordinary email addresses in a saved chat whose file was shortened are no longer hidden.**

### Fixed
- 0.60.892.0 could hide every address in a chat after the tool had shortened its chat file. This version goes back to how 0.60.891.0 masked saved chats: the new way hid ordinary addresses or missed logins in shortened chats.

### Known issues
- A login that looks like an email address can show on a later day of a saved chat when the chat file has lost the message that named it. 0.60.890.0 and earlier hid it, because they hid every address; 0.60.891.0 shows it too.
- Addresses that 0.60.892.0 or an earlier version already hid in a saved chat stay hidden there. The tool's own chat file still has them as long as it keeps the message.
