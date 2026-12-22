---
important: data-loss
---
**Importing a document again no longer overwrites what you wrote in its note.**

<!-- behavior-change: document_reimport_keeps_edits_13341 -->

### Fixed
- `gbrain import <file>` and `gbrain import <dir> --convert-documents` keep a note that was edited since its document was imported. Before, the note was replaced with a fresh conversion and counted as imported, even when the document had not changed. Reported by @DaCal90 (#13341).
- When both the note and the document have changed, the note is kept and the new version is reported as not imported. Import it into a second note with `gbrain import <file> --slug <new slug>`, or delete the note with the command the message gives and import again.
- A note nobody edited still follows its document, with no question asked.

Text that an earlier import replaced may still be in the note's history. Run `gbrain history <slug>` to look for it.
