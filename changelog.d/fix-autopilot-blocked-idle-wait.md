**A configuration-blocked autopilot no longer rewrites its lock and heartbeat four times a second.**

### Fixed
- While its worker is not ready, the autopilot daemon looped every 250 ms, touching the lock file and rewriting the heartbeat file each time. A `configuration_blocked` state lasts until a restart, so a blocked daemon did that about 14,400 times an hour for as long as it stayed up. The wait now comes from `notReadyPollMs`: 5 s while blocked, the time left until `retry_at` during a retry backoff (between 250 ms and 5 s), and 250 ms during a normal startup. Measured on a blocked state: 40 heartbeat writes in 10 s before, 2 after (14,400 to 720 an hour). `autopilot --status` staleness is unaffected (it allows at least 6 times the base interval).
