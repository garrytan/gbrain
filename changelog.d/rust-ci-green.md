**Turning on Git durability now also commits the pages that gbrain was just about to leave out, and the checks of the Rust engine finish well within their hour.**

### Fixed
- **`gbrain sources writer git-durability <source> --enable` no longer misses a page that was saved moments before.** If gbrain was still finishing an earlier save at that moment, the page was recorded as skipped after the command had looked for skipped pages. It was in the brain and in its file, but it wasn't committed or pushed until a longer-running gbrain process started.
- **On the Rust engine, gbrain no longer removes the lock of a Git command that is still running in a repository with the reftable format.** That could happen after a gbrain save was killed midway, when somebody committed in the same two seconds. Their commit could then fail or collide with gbrain's next save. gbrain now also compares when a lock was taken before it clears away one that a killed save left behind.

### For contributors
- The tests that move whole brains to the Rust engine and back run side by side, each group with its own database. Every test still runs and is named in the report. To run one file: `bun test ./test/helpers/<file>`.
- The Rust workspace builds without thin link-time optimization, so its 70 test programs are compiled much sooner. The engine that is released is optimized as before.
- Four Rust engine tests that failed now and then wait for what they check instead of for a moment or a size: a copy killed halfway, questions while pages change, two writers on one Git repository (a kill could also empty that test's own list of saves), and commands that wait for each other. Two tests that only make sense on Postgres are no longer reported as skipped on PGLite, which failed the check.
