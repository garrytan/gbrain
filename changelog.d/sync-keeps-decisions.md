---
important: data-loss
---
**What you decided about a Google contact, event or email thread holds through later syncs.**

### Fixed
- **A page you wrote or copied yourself stays after you purge the contact it is about.** The sync doesn't take it for the contact's own page any more, so it neither writes on it nor deletes it.
- **A page you made private stays the only page of its item when you write it anew.** When `put_page`, `capture` or `revert_version` replaces the page of a contact, event, email thread, meeting or GitHub issue and the new text leaves out the line that names the item (for example `event_id`), the page keeps that line, as it keeps `visibility: private`. To take it out, use `edit_page`.
- **Every page about a contact or event that turns private is private too,** also one that you changed or that is stored in parts because it is long. Your text stays as it is. If its file has changes that the brain doesn't have yet, only the brain's copy is marked and the sync says so.
- **Apple Contacts suggestions come only from pages that the sync made.** A page of your own that names a contact is no longer taken for that contact's card.
