---
important: data-loss
---
**What you decided about a Google contact, event or email thread holds through later syncs.**

### Fixed
- **A page you wrote or copied yourself stays after you purge the contact it is about.** The sync doesn't take it for the contact's own page any more, so it neither writes on it nor deletes it.
- **When you write the page of an item anew, the item's next page is as private as yours.** If `put_page`, `capture` or `revert_version` replaces the page of a contact, event, email thread or meeting and leaves out or changes the line that names the item (for example `event_id`), it now notes the item (`was_page_of`). A page that the item gets later takes over `visibility: private` and the other limits. What you wrote anew about a contact is your own page: no sync writes on it or deletes it. A GitHub issue keeps its one page.
- **Every page about a contact or event that turns private is private too,** also one that you changed or that is stored in parts because it is long. Your text and the header in its file stay as you wrote them. On your own page with mail from someone on your private-senders list, that includes the marks that keep models from reading it. If its file has changes that the brain doesn't have yet, only the brain's copy is marked and the sync says so; after you import the file, the next sync marks the page again. A page that the sync made and whose file you edited is marked once that edit is imported. Contributed by @DaCal90.
- **Apple Contacts suggestions come only from pages that the sync made.** A page of your own that names a contact is no longer taken for that contact's card.
