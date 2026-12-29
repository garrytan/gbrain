**A Postgres brain with tables of another program in it can be copied or moved to the opt-in Rust engine.**

### Added
- `gbrain engine copy`, `compare` and `move` take `--leave-out other-tables`. Tables that gbrain didn't make stay in the old brain, and the end lists them by name. Without it the command stops and names them, as before, and now says how to go on.
- A table of another program that gbrain's database role may not read is named and never counted, so it no longer ends the copy. What the retired shadow mode left counts as gbrain's own. Contributed by @DaCal90.
