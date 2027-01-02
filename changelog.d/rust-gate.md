**Nothing that touches the Rust engine or the move between engines reaches `master` untested.**

- **One required check.** `rust-addon-required`, until now an empty check, passes only when Linux with the durability proof, macOS, and the moves from PGLite and from Postgres all succeeded on exactly that commit. Red, skipped, cancelled, timed out, missing or from an older commit: it blocks.
- **Both databases are proved.** Each move job shows that its brains came from its own database.
- **Other changes don't wait.** They pass the check in about a minute and use no Mac.
- **Macs:** at most two at once. A red Rust run on `master` now opens an issue, like the other test runs.
