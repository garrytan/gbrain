**The write consumer's log line now says whether a slow step was computing or waiting for the machine.**

### Added

- A `[persistence]` line that reports a slow or failed phase, and the `phase` block of `gbrain sources writer status --json`, carry two more numbers beside `loop_lag_ms`: `phase_ms`, how long the phase has run, and `phase_cpu_ms`, how much CPU the process's main thread used in that time. `loop_lag_ms` alone reads the same for a server stuck in its own code and for one the host did not run (too many processes for its CPUs, CPU throttling, memory pressure), so a lag of minutes did not say which of the two to fix. When `phase_cpu_ms` is close to `phase_ms`, gbrain was busy; when it is far below, the thread was waiting.
