**Pages save again right after a checkout refresh that ran into another sync.**

### Fixed
- When `gbrain sources refresh` met another sync of the same source, it stopped after a few seconds but left the refresh open. Saves to every source in that checkout were then held or refused for minutes, and gbrain reported a refresh whose process was gone. The refresh now completes and reports `sync_deferred`; the running sync or the next one imports the new commits. (#14006)

<!-- behavior-change: refresh_meets_running_sync_14006 -->
