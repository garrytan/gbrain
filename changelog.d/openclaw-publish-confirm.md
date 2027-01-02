**The run that publishes the OpenClaw plugin is green once ClawHub shows it.**

### Fixed
- The run that publishes each Stable's plugin on ClawHub ended red although the plugin was published, because ClawHub refuses the second sign-in its own wait needs. GBrain now waits itself until the version from that commit is public, and the run fails only when it isn't.
