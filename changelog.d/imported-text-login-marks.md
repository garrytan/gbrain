**Text that only looks like an email address is marked again in imported chats, compiled context and core memory.**

### Fixed
- Email addresses stay readable as you wrote them. Text that belongs to a login and only looks like an address gets the `<REDACTED:user-pattern>` mark again in `gbrain transcripts ingest`, `gbrain import --calls` and the conversation archive, and `[redacted email]` in core memory. `gbrain compile-context` leaves such a page out and names it. An ordinary address in a line about a password can get the mark too.
- A password that an earlier version hid stays hidden when you import the same chat again.
- A chat whose speakers are shown by their email addresses no longer gets its messages twice when you import it again.
- A pattern of your own that matches part of an address hides the whole address in core memory.

Reported by @DaCal90, who also worked out where it came from. Contributed by @DaCal90.
