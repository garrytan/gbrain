---
important: data-loss
---
**Two more `gbrain doctor` checks no longer tell you to delete a page once its text exists somewhere else.**

### Fixed
- When a page sat in the `default` source and its file belonged to another source (`multi_source_drift`), doctor told you to sync that source again and then delete the `default` page. The synced page has only what is in the file, so any links, timeline entries and facts of the deleted page were gone for good once it was purged, 72 hours later by default. Doctor now says how to compare the two pages and leaves the choice to you. It also no longer says that the full sync deletes nothing: a full sync deletes the pages of files that are gone from the folder.
- For notes saved in a skills source (`shared_skills_sources`), doctor told you to copy the note and delete the old one. The copy doesn't have the old note's history, the links other pages make to it, or its links to pages that exist only in the skills source. The printed command also wrote to `note.md` in your current folder and would have replaced a file of yours with that name. Doctor now says how to copy the note without a file, what the copy lacks, and leaves the old one alone.
- The `CHANGELOG.md` in v0.60.883.0 gives the same advice for a note in `personal-skills`: copy it to `default` and remove the old one with `gbrain delete`. Leave that last step out. The release page is already corrected.

If you followed the old advice and the page hasn't been purged yet, `gbrain restore <slug> --source <source> --force` brings the page back.
