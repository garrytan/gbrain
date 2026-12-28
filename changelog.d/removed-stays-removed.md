---
important: data-loss
---
**A chat or page you removed stays removed when you import the chat or the folder again.**

<!-- behavior-change: removed_pages_stay_removed -->

### Fixed
- A saved chat with a page you purged stays out, also when the chat has gone on since, both with `gbrain transcripts ingest` and with the ChatGPT and Claude connectors. The run says how many chats it left out. To let one back in: `gbrain pages unpurge <slug>`, then import the chat again.
- A page you deleted stays deleted when you import its folder again, also after the nightly cleanup. If its file changed, the import names it and leaves it out. To have the page: `gbrain pages kept restore <id>`, or `gbrain put <slug>` with the file.

### Known limits
- Images and code files in an imported folder, and brains without managed writes, still import a deleted page's file once the nightly cleanup has erased the page.
- A new note under the name of a page you deleted earlier is refused by name too; save it with `gbrain put`.

Contributed by @DaCal90.
