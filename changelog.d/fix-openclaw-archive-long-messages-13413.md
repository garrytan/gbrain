---
important: data-loss
---
**Long OpenClaw messages are saved whole.**

### Fixed
- The conversation archive saved only the first 8,000 characters of a long OpenClaw message, or only a note in place of one over 128 KiB, and reported success. Messages of any length are now saved whole. A message the Gateway can't return whole is saved as far as it comes, and the run and `gbrain doctor` say that its session was read only in part. (#13413, reported by @DaCal90)
- After the upgrade, upkeep goes over your old OpenClaw sessions once and puts the whole text in the place of the shortened one, on the same pages. This works for sessions OpenClaw still lists.
