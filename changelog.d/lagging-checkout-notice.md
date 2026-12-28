**When a local edit keeps a checkout from updating, `gbrain git commit-push` now says that it stays behind until the edit is committed or put back.**

<!-- public-surface: no-behavior-change: only the wording of a notice and one more field in the JSON result -->

### Fixed
- The notice used to say "The next commit-push or --pull catches it up". That was wrong while a tracked file stayed edited: every later push and pull stopped at the same file. It now says how many commits the checkout is behind, since when, which files are in the way, and what ends it.
- `--json` has the same as `behind`: `commits`, and `since`, the date of the oldest commit the checkout lacks.
