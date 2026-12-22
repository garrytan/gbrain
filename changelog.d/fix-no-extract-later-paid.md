---
important: security
---
**Text saved with `gbrain sync --no-extract` no longer reaches the paid model through an older fact extraction for the same page.**

### Fixed
- On a brain without managed persistence, a queued fact extraction read the page as it was when the job ran. When the page was changed and saved with `gbrain sync --no-extract` or `gbrain import` in between, the new text went to the chat provider and was paid for. Since v0.60.880.0 this also happened when the earlier job was lost or had failed. A job and a page's waiting mark now only count for the revision of the page they were made for, on PGLite and Postgres. Any saved change ends them, a changed tag, title or date included, and a later write or sync without the flag offers the page again (#13452).
- `gbrain jobs submit facts-absorb` extracts the page as it is when you submit the job. If the page is saved again before the job runs, the job ends as `superseded` (#13452).
- A running `gbrain serve` or `gbrain jobs work` no longer starts a queued extraction after the page was saved with `--no-extract`, and `gbrain tag` no longer revives an extraction that such a save ended (#13452).
- A sync or a connector only offers the version of a page that it saved itself. When a `gbrain import` from another folder wrote the same page between the save and the offer, the imported text was sent to the paid model (#13633).

### Changed
- The help text for `gbrain sync --no-extract` says that the flag skips fact extraction too.
- Fact extractions still waiting from a version before v0.60.880.0 end without a model call, because they don't say which version of the page they were queued for. The pages are unchanged. Each is offered again at its next change, or with `gbrain jobs submit facts-absorb` (#13452).

<!-- behavior-change: no_extract_ends_older_offers_13452 -->
