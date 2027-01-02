**A shared brain checkout no longer falls behind its remote without anyone noticing: files that already match no longer hold it back, and gbrain asks about the ones that differ.**

<!-- behavior-change: shared_checkout_catches_up_15140 -->

### Fixed
- **Files that already hold the incoming content no longer keep a checkout behind.** Before, one tracked file edited to exactly what the remote had was enough to stop every later update. gbrain now moves past such files without rewriting them. A file that differs still stops the move and is left alone (#15140).
- **All files in the way are found, however many there are.** Git cuts its own list at about 4,000 characters, so with hundreds of files gbrain missed some and could name a path that doesn't exist.
- **gbrain says what to do about each file in the way:** whether your edit merges with the remote's version, conflicts with it, or belongs to a file deleted on one side, with the command for each. Where a command would take the only copy of something (a file in no commit yet, a staged version, lines a Git filter leaves out of commits), it says how to keep that first.
- **It gets louder with time.** After 6 hours with files in the way, every push and pull adds a question for you, and `gbrain doctor` fails its `checkout_lagging` check, so `gbrain doctor --alert` reports it. After 12 hours doctor fails whatever the reason. Doctor also says when the remote was last read. This check looks at checkouts gbrain doesn't manage itself. Exit codes of `gbrain git commit-push` are as before, except that a file you deleted with `git rm` counts as a local edit (exit 0), no longer as a file only this machine has (exit 27).
- **Your own lines in `.gitignore` and `.git/info/exclude` stay exactly as they are.** `gbrain sync`, `gbrain sources harden` and `gbrain git guard --install` only add their line at the end now; they used to write the whole file again.
