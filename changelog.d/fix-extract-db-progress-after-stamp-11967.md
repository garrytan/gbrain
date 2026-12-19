**`gbrain extract all --source db` keeps its links progress when the final completion stamp fails, so the next run resumes instead of rewriting every link batch.**

### Fixed
- **Links-walk progress cleared before the completion stamp** — `extract all --source db` saves its links-walk progress per committed batch and cleared it once both phases had run, before the step that stamps the pages both phases completed. That step first reads the pages' current revisions; when the read failed, the command failed with its progress already gone, and the next run wrote every link batch again. The progress is now cleared only after the stamp, so a failed stamp leaves the run resumable, and the retry stamps the pages without repeating their link writes. (#11967)
