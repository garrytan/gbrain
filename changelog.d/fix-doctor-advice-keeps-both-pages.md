---
important: data-loss
---
**Two more `gbrain doctor` checks no longer tell you to delete a page once its text exists somewhere else.**

### Fixed
- When a page sat in the `default` source and its file belonged to another source (`multi_source_drift`), doctor told you to sync that source again and then delete the `default` page. The synced page has only what is in the file, so any links, timeline entries and facts of the deleted page were gone for good 72 hours later. Doctor now says how to compare the two pages and leaves the choice to you.
- For notes saved in a skills source (`shared_skills_sources`), doctor told you to copy the note and delete the old one. The copy doesn't have the links other pages make to the old note, or its history. Doctor now says how to copy the note, what the copy lacks, and leaves the old one alone.

If you followed the old advice in the last 72 hours, `gbrain restore <slug> --source <source> --force` brings the page back.
