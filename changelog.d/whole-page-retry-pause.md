**Conversation extraction pauses a page after three failures on the same section.**

### Fixed
- Conversation fact extraction stops repeating paid work when the same section fails on three full runs. The page stays unfinished and keeps its prior facts. The command's output and `gbrain doctor` list each paused page with the command that tries it again, `--retry-paused`; add `--dry-run` to preview without model calls. Contributed by @DaCal90 (#11579).

<!-- behavior-change: whole_page_extraction_retry_pause -->
