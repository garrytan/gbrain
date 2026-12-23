**On a git-canonical source, reverting an agent's edit in Git now takes it out of the brain too.**

### Fixed

- When you undid an agent's edit with `git revert` or a reset, `gbrain sync` reported success, but the page kept the undone text and then refused every write with `source_changed`. The page now follows the commit and takes writes again. A page that is already stuck this way is fixed by the first `gbrain sync` after the upgrade. This only affects sources switched with `gbrain sources canonical <id> --to git` or added with `gbrain sources host-repo`. (#13712)

Contributed by @DaCal90.
