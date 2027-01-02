**Turning on Git durability now also commits the pages that gbrain was just about to leave out, and the checks of the Rust engine finish well within their hour.**

### Fixed
- **`gbrain sources writer git-durability <source> --enable` no longer misses a page that was saved moments before.** If gbrain was still finishing an earlier save at that moment, the page was recorded as skipped after the command had looked for skipped pages. It was in the brain and in its file, but it wasn't committed or pushed until a longer-running gbrain process started. The same goes for pages that are being committed while Git is turned off and on again. Contributed by @DaCal90.
- **On the Rust engine, in a repository with the reftable format, gbrain no longer takes a new lock for the one it saw half a second earlier.** After a gbrain save was killed midway, it could remove the lock of somebody's `git commit`, which then failed. A single Git command that takes the lock within two seconds after the killed save and holds it for longer than half a second can still lose it.

### For contributors
- The tests that move whole brains to the Rust engine and back run side by side, each group with its own database. Every test still runs and is named in the report. To run one file: `bun test ./test/helpers/<file>`.
- The Rust workspace builds without thin link-time optimization, so its 70 test programs are compiled much sooner. The engine that is released is optimized as before.
- Four Rust engine tests that failed now and then wait for what they check instead of for a moment or a size: a copy killed halfway, questions while pages change, two writers on one Git repository (a kill could also empty that test's own list of saves), and commands that wait for each other. Two tests that only make sense on Postgres are no longer reported as skipped on PGLite, which failed the check.
