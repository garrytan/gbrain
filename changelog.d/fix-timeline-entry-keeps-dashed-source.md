**A timeline entry whose source has a dash is refused instead of being stored wrong.**

### Fixed
- `add_timeline_entry` and `gbrain timeline-add --source` wrote the bullet `- **date** | source — summary`, so a source such as "Email - Bob" or "Call with Sam — Partner" read back as source "Email" and summary "Bob — Closed round". The entry reported `ok` and the split values went to the page file and the database. The render check now compares the source and summary it reads back with the ones sent and, when they differ, `add_timeline_entry` refuses the entry with the existing "cannot be represented losslessly" error, so nothing wrong is stored. Entries that read back as sent are unchanged.
