**Rust CI checks on a pull request finish sooner: the Linux addon is built once per run and shared, Rust builds reuse a compiler cache, and the PGLite and PostgreSQL shadow tests run side by side.**

### Changed
- The Rust engine workflow builds the Linux addon in one job and hands it to every Linux job that needs it, instead of each job building its own.
- Linux addon builds that miss the addon cache reuse compiled crates through a compiler cache, so they spend less time compiling.
- The shadow seed and follow tests now run as two jobs at the same time, one on PGLite and one on PostgreSQL, instead of one after the other.
- The macOS addon cache now names the runner image and the macOS SDK, so an image or Xcode update builds the addon again. The macOS snapshot build has its own time limit.
- A job re-run after the one-day addon hand-off has expired takes the same addon from the cache, and a re-run of all jobs before it expires replaces the hand-off instead of failing.
