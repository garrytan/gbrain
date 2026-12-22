---
important: data-loss
---

**A contact, mail thread or meeting you purge stays purged when it changes.**

### Fixed
- After `gbrain delete <slug> --purge` of a connector page, the next change to that item saved it again: a new message in the thread, a new job title on the contact, an edited event, or a gbrain release that shows the page differently. gbrain now remembers a hash of the item's own id, for Google and Apple contacts, Gmail threads, calendar events, meetings, Slack and iMessage days, GitHub items, published works and chats, and skips the item on every sync. No file or commit is made for it. `gbrain pages unpurge <slug>` lets it back in.
- Purges you made before this release are covered by the page's name and the id hash at its end. A contact purged earlier can still come back once its name changes, and a different contact with the same name is refused until you unpurge that page.
