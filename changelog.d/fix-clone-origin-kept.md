---
important: data-loss
---
**gbrain keeps the clone of a source added by URL when its `origin` address isn't the one it expects, and sync works again when a Git rule rewrites addresses.**

### Fixed
- `gbrain sources restore` no longer replaces a clone whose `origin` was changed or removed. Before, it deleted the old folder, with commits that weren't pushed, stashes and uncommitted edits, and said the folder had been missing. It now keeps the clone and prints how to repair it. A clone Git can't read is kept too. (#13585)
- `gbrain sync` no longer refuses a good clone because of a Git rule such as `url."ssh://git@github.com/".insteadOf https://github.com/`, or one that adds an account to the address. A rule that leads to another repository, to plain `http` or to an internal `https` address is still refused, and the message names the rule. (#13585)
- When gbrain clones a source again, it no longer deletes what was in the folder. If the folder had no `.git` but still held files, they are kept beside the new clone and gbrain says where. A clone whose `.git` is on a drive that is offline, or one put back while the download runs, stays where it is. `gbrain sync --dry-run` no longer replaces anything. (#13585)
- When sync does refuse a clone, it prints the `git remote set-url` or `git remote add` command that repairs it. Before, it named a command that doesn't exist, or told you to remove the source, which deletes its pages and facts. (#13585)

Not fixed yet: on a brain where gbrain manages the pages, `gbrain sources reclone` still deletes stashes, files Git doesn't track and commits on other branches of the old clone. Save them elsewhere before you run it.

A clone folder that is gone is still cloned again. A folder an earlier version already replaced can't be brought back by gbrain; look for its commits in another clone or a backup.

<!-- behavior-change: clone_origin_kept_13585 -->

Contributed by @DaCal90
