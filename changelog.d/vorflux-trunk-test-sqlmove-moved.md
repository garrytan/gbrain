**The test that checks the shared SQL statements now says, module by module, which ones have moved into the shared SQL folder.**

### Changed
- Tests only, no behavior change. The `sql-move-check` test now has a short list of the shared-SQL modules whose callers use them. A module on the list must hold its statements only in the shared SQL folder. A module not on the list must still match its old copy character for character. All four modules are on the list today, so the checks that run are the same as before. The list lets the test pass at each step while the work reaches master in smaller pieces.
