**`gbrain doctor` warns about a brain inside a git checkout when `$HOME` is the filesystem root.**

### Fixed
- **`home_dir_in_worktree` with `HOME=/`** — The check walks up from the gbrain home toward `$HOME` looking for an enclosing git checkout, and only when the gbrain home is inside `$HOME`. With `$HOME` set to `/` (a service account or a container user) the containment test compared against `//`, so the walk never started and a brain inside a checkout was reported as outside any worktree. The root now bounds the walk like any other home; a `$HOME` that does not contain the gbrain home still skips it. (#11972)
