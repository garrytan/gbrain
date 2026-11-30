**Shadow mode now tells which adapter code it is checking from the code's own contents, so pull requests stop conflicting over a hand-typed version number.**

### Changed
- The adapter version in the shadow evidence epoch is now computed from the contents of the adapter's source files (and a short list of per-area rule tags) instead of a number someone had to bump by hand. Any edit to those files starts a new evidence epoch by itself; no one has to remember to bump anything.
- A shadow that is already running keeps its epoch. The computed identity of today's code is still `adapter54`, the number master carries now, so nothing already collected is thrown away by this upgrade.
- A change that alters what counts as evidence without touching adapter files (which writes are compared, what a follower must cover) now edits that area's tag in `src/shadow/rule-tags.ts`. Never reuse a tag.

### Fixed
- Two pull requests that each bumped the adapter version no longer collide on the same line, and no longer silently share one evidence epoch by picking the same number.
