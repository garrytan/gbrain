---
important: data-loss
---
**Facts from a note are no longer lost when saving them fails once, or when several notes about the same person are read at the same time.**

### Fixed
- When the disk was full or the database stopped answering while a note's facts were being saved, every later try gave the same old error and the facts never arrived, although the model had already been paid. They are now saved from that first reading, with no second model call: at the next three tries, then after 1 hour, 6 hours, 36 hours and twice 7 days. The job waits in the queue for those later tries, and its error says when the next one comes. (#14013)
- When several notes about the same person or company were read at the same moment, a note that lost its turn four times gave up on its facts and its job still said `completed`. It now takes its turn on the page as it is by then. The same goes for facts about nobody in particular, and for promises found in mail. (#14145)

### Getting back facts that were already lost
- A save that failed in the last 30 days: fix the cause, then run `gbrain jobs retry <id>` for the job `gbrain doctor` names. This now saves the facts without a model call. A job that is waiting for its next try needs nothing from you.
- Facts dropped because notes were read at the same time: `gbrain repair failed-writes` lists the notes to read again, one model call each.

Contributed by @DaCal90 (#14013, #14145).
