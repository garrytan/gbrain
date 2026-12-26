---
important: data-loss
---
**Notes you write on an email, event or contact page stay when that item changes.**

<!-- behavior-change: google_pages_keep_own_text -->

### Fixed
- Text you or your agent added to the page of a Gmail thread, a calendar event or a Google contact was removed the next time the item changed, for example with a new reply. It now moves to "Notes added to this page" at the end of the page and stays through every later sync, also when an event gets another day or a contact another name. A title or header field you changed is kept there too. Text the provider itself removed, such as a deleted message, does not come back. When a deleted item returns, its new page takes the notes over from the hidden one.
- Notes that were removed before this version are still in the page's history (`gbrain history <slug>`) as long as that version is kept.
- A contact page whose header gbrain had rewritten was skipped as somebody's own page on a source without managed writes, and no longer updated.
