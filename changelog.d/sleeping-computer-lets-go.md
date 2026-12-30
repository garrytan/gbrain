**A laptop that falls asleep in the middle of a save no longer stops every other computer from saving for five minutes.**

### Fixed
- On a Postgres brain that several computers share, a computer that went to sleep in the middle of a write could keep a lock that every save needs. Postgres now ends that unfinished step after 15 seconds instead of five minutes, and the other computers save again. One case still takes up to five minutes: a computer that fell asleep at the moment it was writing a page's file or changing a source's folder. The save on the sleeping computer is either there or its agent is told to look it up; it is never saved twice.
- `gbrain sources writer release --lost-owner` waits for such a lock instead of failing with "canceling statement due to lock timeout". When it still can't go through, it says why, with `--json` too.
- When that command refuses because the lost computer was in the middle of a save, it now says how many minutes to wait. It used to say two minutes, and it could take more than six.

Reported and measured by @DaCal90 on #14793.
