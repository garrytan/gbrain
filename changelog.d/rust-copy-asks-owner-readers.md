<!-- behavior-change: engine_move_asks_owner -->
**Moving a brain to the Rust engine now checks first which pages and sources the owner's agents may read.**

### Changed
- `gbrain engine move`, `copy` and `compare` stop when a page has readers and the brain's owner isn't one of them, also with `--limited-as-private`. They name the pages and what the owner can do.
- They also stop at a source of another member that none of the owner's keys lists.
- If one of the owner's keys or agents reads only some of the sources today, they name it and go on with `--leave-out source-limits`, because a key on the Rust engine has no list of sources.
- An older version of a page whose readers left the owner out is kept beside its page and comes back with `gbrain engine back`.
- A move that was stopped while the brain was closed for saves opens it again before it checks, so a brain that is refused takes saves.
- Only one `gbrain engine move` or `engine back` runs at a time: a second one is refused and changes nothing. If two with a `config.json` of their own meet on one brain, one of them stops and says so. Until now the old brain could take saves again after it had moved, and those were lost on the way back.

Undo: revert the commit. It changes no stored data.
