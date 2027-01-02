**Nothing that touches the Rust engine or the move between engines reaches `master` untested.**

- **One required check.** `rust-addon-required`, until now an empty check, passes only when Linux with the durability proof, macOS, and the moves from PGLite and from Postgres all succeeded on exactly that commit. Red, skipped, cancelled, timed out, missing or from an older commit: it blocks.
- **Both databases are proved.** Each move job shows that its brains came from its own database.
- **Other changes don't wait.** They pass the check in about a minute and use no Mac.
- **Macs:** at most two at once. A red Rust run on `master` now opens an issue, like the other test runs.
- **The Rust engine's checks finish sooner.** On Linux and macOS the Rust test programs now run side by side instead of one after another, and on Linux the tests that use the real engine through `gbrain` run at the same time too. The same tests run as before. The four programs that kill a brain after a set time, again and again, still run one at a time.
- **The Google source's move is tested from Postgres too,** and four more files that the engine depends on start its jobs. Reported by @DaCal90.
