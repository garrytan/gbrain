**Stopping `gbrain jobs work` no longer waits out an extra 5-second poll when the stop arrives while the worker is checking an empty queue.**

### Fixed
- A stop or restart signal that landed while the jobs worker was checking for work was dropped, so the worker slept one full idle poll (5 seconds by default) before it exited. It now exits as soon as the check returns. No job was lost or delayed by this.

### Tests
- The queue-wake test that turned the nightly E2E run red (#6040) hung on that dropped stop. A forced case now covers it on PGLite, direct Postgres and PgBouncer.
- The `gbrain doctor` content golden no longer fails on a slow machine, where doctor prints an extra timed progress line naming whichever check is running.
