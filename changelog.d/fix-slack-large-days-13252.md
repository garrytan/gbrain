---
important: data-loss
---
**A Slack day over 1 MiB takes new, edited and deleted messages again on an unmanaged brain (#13252).**

### Fixed
- Once a Slack day had grown past 1 MiB, an unmanaged brain could not write it again. Every later sync reported the day as failed and left its page as it was. The sync now reads the stored day whole before it writes the new one, as a managed brain does. Its facts and takes tables are kept, and the facts of changed messages are retired.
- Meetings and other connectors that publish through the same step use the same code. It reads pages up to 24 MiB.
- When a sync writes a page again on an unmanaged brain, `visibility: private` and `readable_by` that a person set on it stay.
- A day over 1 MiB recorded in Git is left as it is while its file holds edits that are in no commit or that gbrain hasn't imported. The sync names the file and reports `partial`. Import or discard the edits, and the next sync goes on.
