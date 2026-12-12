**A supervisor PID file left by a reboot no longer blocks the worker when its pid is reused.**

### Fixed
- `gbrain jobs supervisor` treats a PID file last written before the current boot as stale, even when its pid is alive. A reboot kills the supervisor before its exit listener removes the file, and after boot the pid can belong to any process. On macOS, where the PID file has no start time, every restart exited "Supervisor already running" and the queue stopped until someone deleted the file by hand.
- `gbrain jobs supervisor stop` reports `stale_pid_file` for such a file and no longer sends SIGTERM to the unrelated process.
- `readSupervisorPid` (status, doctor, upgrade restart) reports such a file as not running.
