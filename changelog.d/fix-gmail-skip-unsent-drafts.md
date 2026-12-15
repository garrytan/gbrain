**Gmail sync no longer counts an unsent draft as your sent reply.**

### Fixed
- A draft saved in a Gmail thread no longer opens a false "waiting on them" loop, closes a real "reply owed" loop, or moves the thread page's date to the draft time. Messages labeled `DRAFT` without `SENT` are left out when a thread is read; sent mail imports as before, and the metadata-only attachment path still sees every message.
