**On the opt-in rust-next engine, a page keeps its facts and takes when you save it again without their table.**

### Fixed
- Saving a page with a new text that left out its facts or takes table deleted them without a word, for the owner and on the command line. The page now keeps the table, as on PGLite and Postgres, and the answer says so. Somebody else who saves such a page is no longer refused. A table without rows still takes them all away. Contributed by @DaCal90.
- A facts table whose marker or row can't be read any more is refused, so that nothing is lost with it.
- `remember` works again on a page whose facts table was emptied down to its two markers.
- The engine opens a brain's search files also when a program it has just started, such as Git, still holds them for a moment.

<!-- public-surface: no-behavior-change: only a brain whose config names the opt-in rust-next engine is touched -->
