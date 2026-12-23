---
important: data-loss
---
**gbrain keeps the clone of a source added by URL when its `origin` address isn't the one it expects, and sync works again when a Git rule rewrites addresses.**

### Fixed
- `gbrain sources restore` no longer replaces a clone whose `origin` was changed or removed. Before, it deleted the old folder, with commits that weren't pushed, stashes and uncommitted edits, and said the folder had been missing. It now keeps the clone and prints how to repair it. A clone Git can't read is kept too. (#13585)
- `gbrain sync` no longer refuses a good clone because of a Git rule such as `url."ssh://git@github.com/".insteadOf https://github.com/`, or one that adds an account to the address. (#13585)
- When sync does refuse a clone, it prints the `git remote set-url` or `git remote add` command that repairs it. Before, it named a command that doesn't exist, or told you to remove the source, which deletes its pages and facts. (#13585)

A clone folder that is gone is still cloned again. A folder an earlier version already replaced can't be brought back by gbrain; look for its commits in another clone or a backup.

<!-- behavior-change: clone_origin_kept_13585 -->

Contributed by @DaCal90
