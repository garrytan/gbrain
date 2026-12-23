**A failed model call no longer throws away the sections of a conversation page that were already read.**

### Fixed
- When fact extraction fails partway through a conversation page, also on a rate limit, the sections finished before the failure are kept and the next run starts at the one that failed. The page still counts as unfinished. The command's output and `gbrain doctor` say how many sections are saved and how many are left. Contributed by @DaCal90 (#11579).
- Conversation facts are stored with the privacy their page has at that moment, and a run stops cleanly when its page is gone.

<!-- behavior-change: failed_page_keeps_finished_sections -->
