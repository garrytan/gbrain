---
important: data-loss
---
**A large page whose file differs from the database can be repaired again.**

### Fixed
- **`gbrain sources reconcile` and `gbrain repair file-drift` work on pages of over about 1 MB.** Their previews stopped with an error, so there was no way to let the file or the database win on such a page. A preview writes nothing. Applying it takes the chosen side's text whole; with the file, the page keeps what only the database has: Timeline entries recorded there, and with `sources reconcile` tags and private facts too.
- **Both commands say what went wrong.** `sources reconcile` printed "could not complete" for every unexpected error and now prints the cause. When `repair file-drift --prefer file` can't keep the file as it is, it names the `sources reconcile` command that can.
