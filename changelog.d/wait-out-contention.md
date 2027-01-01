**Long runs wait while the database is busy and then go on, instead of stopping or skipping pages.**

### Fixed
- A long run of saves no longer stops, or skips pages it has already paid a model for, because the database was busy for five seconds ("Write admission is temporarily blocked by database contention"). Reading facts from conversations (`gbrain extract-conversation-facts`) and `gbrain repair <kind> --apply` now wait up to ten minutes for each save and then go on by themselves. A stop ends the wait, and a facts reading that ends at its cost cap still saves the pages it has paid for.
- When the database connection dropped during a save and the database was then busy, GBrain could answer that nothing was saved although the save went through. It now says the outcome is unknown and how to look it up.
- A cancelled maintenance run now stops repairing pages before the next one; it went on to the end or to its time limit.
