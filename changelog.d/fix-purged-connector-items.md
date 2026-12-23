---
important: data-loss
---

**A contact, mail thread or meeting you purge stays purged when it changes.**

### Fixed
- After `gbrain delete <slug> --purge` of a connector page, the next change to that item saved it again: a new message in the thread, a new job title on the contact, an edited event, or a gbrain release that shows the page differently. gbrain now remembers a hash of the item's own id, for Google and Apple contacts, Gmail threads, calendar events, meetings, Slack and iMessage days, GitHub items, published works and chats, and skips the item on every sync. No file or commit is made for it. `gbrain pages unpurge <slug>` lets it back in.
- Purges you made before this release are covered by the page's name and the id hash at its end. A contact purged earlier can still come back once its name changes, and a different contact with the same name is refused until you unpurge that page.
- A page with saved facts that you purge stays purged on a full sync, also when its file has other settings than the page had.
- A purge that is replayed after you restore a backup keeps the item's id too, so the item stays away even when the backup is older than its page.

### Added
- New messages in a purged mail thread, chat or channel day are not saved, because the conversation stays purged as a whole. The sync and `gbrain doctor` (`purged_new_messages`) now say how many messages that was, without names or text, and `gbrain pages unpurge <slug>` lets the conversation back in. For purges you made before this release the count starts at the first sync after the upgrade.

### Changed
- A `purged_content` refusal says that you purged the item, or one of the same name with an earlier version, and how to undo it.
