---
important: data-loss
---
**`gbrain migrate` no longer switches to an incomplete or outdated brain after an interrupted run.**

### Fixed
- **An interrupted migration picks up what changed.** When you ran it again, it skipped every page the first run had copied, even if the target was gone by then or you had edited or deleted the page since. It now copies those pages again and removes the deleted ones. It switches only when both brains hold the same pages.
- **A target with pages of its own is refused.** If you wrote a note into the half-copied brain, `gbrain migrate` names it and leaves that brain as it is.
- **Settings you change between two tries no longer block your attachments.** The next try first brings the copied settings up to date. When attachments can't be copied because a setting differs, the message now names it.
