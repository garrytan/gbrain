**An upgrade no longer fails for good at migration 0.53.0 after a first `gbrain init` that was cut off.**

### Fixed
- On Postgres, a first `gbrain init` that stopped after it had registered the content folder left a setup that `gbrain apply-migrations` could never finish: turning managed writes on waits until no other writer holds a lock, and the run counted its own. It now leaves out the lock of the run it is part of; the lock of any other process still stops it.
- A brain that gave up on 0.53.0 after three such runs tries again by itself at the next upgrade. No `--force-retry` is needed.
- When 0.53.0 is refused for another reason, the message now says what to do next and not only what went wrong.
- A test of a sync's pace no longer fails when the runtime collects garbage in the middle of it.
