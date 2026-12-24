**`gbrain serve` keeps running when its log file can't be written or rotated.**

### Fixed

- A full disk, or a log in a folder the service can't write to, no longer stops `gbrain serve`. Before, it exited when the log reached 10 MiB, and stopped again at every restart.
- When the log can't be rotated, serve notes it once in the log, keeps writing to the same file and tries again after another 10 MiB. The older copies stay. On a full disk, new log lines are lost until there is space.

Reported in #13540. Contributed by @DaCal90.
