**The opt-in Rust engine answers right in five cases where it didn't.**

### Fixed
- **A new line in a timeline takes no text from the entry above it.** `add_timeline_entry` puts it below everything that belongs to that entry, whether it's indented or not.
- **`gbrain correct` works on a brain as `gbrain-engine create` makes it.** At the terminal each source that the brain follows is the user's own.
- **A correction that takes a fact back can be sent again** and gets the same answer.
- **`capture` says that a text is kept only if it's still on its page.** If the page was changed and the text is gone from it, the call is refused with `revision_required`, as on PostgreSQL, and names the page.
- **In a copy from PostgreSQL, somebody who left a job doesn't work there any more.** Relationships keep the dates that their links table or `add_link` gave them, until that line of the page changes.

Reported by @DaCal90. Nothing changes for brains on PostgreSQL or PGLite.
