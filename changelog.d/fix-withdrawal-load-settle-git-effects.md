**The forgotten-facts Git test waits for queued page commits before committing its own withdrawal files.**

### Fixed
- `test/withdrawal-files-load.test.ts` called `put_page` (whose Git publication runs asynchronously) and then committed withdrawal files with `git add` in the same checkout, so the two could collide on `.git/index.lock`. It now calls `settleManagedGitEffects` after those page writes, as the helper is meant for.
