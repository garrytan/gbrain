**Conversation extraction pauses a page after three failures on the same section.**

### Fixed
- Conversation fact extraction stops repeating paid work when the same section fails on three full runs. The page stays unfinished and keeps its prior facts. Doctor shows the pause, and `--retry-paused --dry-run` previews a targeted retry.

<!-- behavior-change: whole_page_extraction_retry_pause -->
