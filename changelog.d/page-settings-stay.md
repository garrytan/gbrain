---
important: security
---
**A page keeps the settings and notes you gave it when a connected service updates it or somebody saves it again.**

### Fixed
- When an item changes at GitHub, Google, Slack or another connected service, the settings in its page's header stay as you wrote them. A renamed contact, a mail thread with a new name, an event on another day and a GitHub repository with a new name get new pages, and your settings go along to them.
- When a chat goes on after its page was saved, the settings in that page's header stay, also when the page gets a new name or a second page.
- When `gbrain put`, `gbrain capture` or an agent replaces a page, a setting in its header that the new text leaves out stays as it was. The answer names it under `labels_kept`. To change a setting, write its new value. To remove one, take its line out with `edit_page`.
- When a Slack channel or a meeting becomes private or is deleted, its page's file leaves the checkout. If you had added notes to that file and neither committed nor synced them, they were deleted with it. Now the file stays as it is and the sync names it.
- A page of your own that names a contact or an event by its ID stays when the event is moved or cancelled or the contact is renamed. The sync could take it for the item's page and delete it.

### Changed
- The pages of a Slack channel that was private stay private when the channel is public again. On a brain without managed writes, the next update of each page used to open it. To open one, write `visibility: world` in its header.
- When you change the contacts folder of a Google source, a contact page you had edited stays in the old folder next to the new page. Both keep the settings in their header.

<!-- behavior-change: connector_updates_keep_page_settings -->
<!-- behavior-change: whole_page_saves_keep_settings -->
<!-- behavior-change: connector_page_file_notes_stay -->
