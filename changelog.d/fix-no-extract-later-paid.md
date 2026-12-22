---
important: security
---
**Text saved with `gbrain sync --no-extract` no longer reaches the paid model through an older fact extraction for the same page.**

### Fixed
- On a brain without managed persistence, a queued fact extraction read the page as it was when the job ran. When the page was changed and saved with `gbrain sync --no-extract` or `gbrain import` in between, the new text went to the chat provider and was paid for. Since v0.60.880.0 this also happened when the earlier job was lost or had failed. A job and a page's waiting mark now only count for the text they were made for, on PGLite and Postgres (#13452).
- `gbrain sync --no-extract` ends any fact extraction for the pages it saves that has not reached the model yet, also when only a tag or the title changed. A later write or sync without the flag offers the page again (#13452).

### Changed
- The help text for `gbrain sync --no-extract` says that the flag skips fact extraction too.
