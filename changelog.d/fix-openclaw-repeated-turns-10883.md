**Dream no longer reads the same OpenClaw turns twice when compactions of one session overlap.**

### Fixed
- When OpenClaw compacts turns that an earlier compaction already saved, for example after a failed one, Dream now reads only the turns that are new. Before, it read and paid for the repeated turns again and could write a second set of pages about them. A few new turns come with up to 1,500 characters of the turns before them, marked as already processed. (#10883, contributed by @PropFunderBrett and @Masashi-Ono0611)
- Every compaction is still saved whole, and Dream reads the whole file whenever it isn't certain that it reads the turns from an earlier one. If Dream gives up on an earlier file, a later one no longer brings its turns back: they stay saved, and `gbrain dream --input <file>` reads them.
- This works for compactions saved after the upgrade. Pages written twice before it stay, and fact extraction and the transcript list still see the repeated turns.

<!-- behavior-change: dream_reads_openclaw_turns_once_10883 -->
