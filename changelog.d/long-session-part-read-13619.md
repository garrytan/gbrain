---
important: data-loss
---
**OpenClaw compaction no longer marks a long session part as read when gbrain has read only its first 8,000 characters.**

### Fixed
- On a Postgres brain, when OpenClaw compacts a session, gbrain reads the first 8,000 characters of the saved part. It then marked the whole part as read, so nothing read the rest, and the 30-day cleanup deleted gbrain's copy of it. Now gbrain records how far it got. The next `gbrain sweep` reads the rest, and the cleanup keeps the part until then. No text is sent to your model twice. (#13619)
- Parts that an earlier version already marked as read stay that way, because reading them again would cost you money you didn't ask to spend. OpenClaw's own session files were never touched. Contributed by @DaCal90.
