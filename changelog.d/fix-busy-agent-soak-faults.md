**Page saves that arrive together while GBrain is taking in new commits wait less for each other.**

### Fixed
- With `persistence.refresh_barrier` on, saves that arrived during `gbrain sources refresh` queued for one lock during their whole acceptance step. On a remote Postgres database with six saves at once, one could use up its 5 seconds in that queue and end with "Write admission is temporarily blocked by database contention"; nothing was saved, and the caller had to send it again. They now share that lock, and only the last step still goes one at a time. The setting is off by default (#6841).

### Changed
- The nightly test that plays several busy agents against one brain follows a write that was accepted but not finished yet, waits for GBrain's own Git commits before it compares, and names what is still open when that takes too long. Its known-failure entry, which expired on November 25 and matched every failure of that job, is gone (#6841).
