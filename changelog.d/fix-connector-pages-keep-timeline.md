---
important: data-loss
---
**Notes you add to a Gmail, Slack, contact, meeting, iMessage or GitHub page stay when the source updates the page.**

### Fixed

- A connector that wrote a page again emptied its timeline: a note added with `gbrain timeline-add` lost its text, and one written by hand was removed. Now the page's timeline stays word for word, in the database and, where the source keeps files, in the file. On a brain with the managed writer, notes added by command already stayed, and ones written by hand now do too (#13667). This covers Google (Gmail, calendar and contacts), Slack, meetings, iMessage, Apple Contacts, GitHub and saved published works.
- GitHub pages on a brain without the managed writer now also keep the facts and takes that are already in them, as the other connectors do. Before, an update erased them, and on an open pull request every sync did (#13634).
- To get back a note an earlier release removed, upgrade first. Then find a version that still has it with `gbrain history <slug> --include-body` and add the note to the page again.

Contributed by @DaCal90
