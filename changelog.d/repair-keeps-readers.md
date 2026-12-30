**The repair for a renamed page no longer shows the old page's records to more people than before.**

### Fixed
- `gbrain repair rename-identity` joins two pages only when nobody reads more of the old page afterwards. A new page with other readers refuses `rename_readers_differ`, changes nothing and says what to do. The sync report, `gbrain sync status` and `gbrain doctor` don't offer to join such a pair.
- The question gbrain asks before the repair says what goes onto the new page and who can read it then, or, when the pair is only closed, what is deleted with the old page.
- `run_skillopt` over MCP runs only skills whose whole name is in `skillopt.allowed_skills`. One name saved as text instead of a list counts as that name.

Two pages with the same readers are joined as before, and so is an old page that everyone could read.

Contributed by @DaCal90 and @Masashi-Ono0611
<!-- behavior-change: rename_repair_keeps_readers -->
