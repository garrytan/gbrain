---
kind: fix
---
Saved session files that gbrain has not read to the end are no longer deleted. Before, the cleanup at the end of a session removed unread ones 90 days after they were written (three times dream.synthesize.corpus_retention_days), also while facts.extraction_enabled was false, and with extraction off a sweep removed partly read ones too. Files that were read still go after the retention. If extraction is off or no model is set up, unread files add up on disk: gbrain doctor (memory_writeback) says how many wait and in which folder, and you can delete the ones you do not need.
