---
kind: default
---
A captured session transcript that gbrain has started to read now stays on disk past the un-ingested limit (three times `dream.synthesize.corpus_retention_days`, 90 days by default) until all of it is read. This includes transcripts an older gbrain left with a progress or failure record. A transcript nothing has tried still goes at that limit. Once `facts.extraction_enabled` is off, so does every started one that this brain captured in its own transcript directory. `gbrain doctor` (`memory_writeback`) names each transcript that stays longer and prints how to have it read or delete it. `gbrain sweep --retry-failed --apply` now resets a file's failure record instead of removing it.
