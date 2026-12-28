**An OpenClaw turn that is retried after a failed skill lookup no longer gets the session-start brief or the suggestions twice.**

### Fixed

- When the first skill lookup of a turn failed or missed its deadline and OpenClaw then retried the turn twice after provider errors, the third attempt carried the session-start brief (or the suggestions) a second time. The plugin code version goes to 25: rerun `gbrain setup openclaw` with the flags you installed with, then restart the gateway.
