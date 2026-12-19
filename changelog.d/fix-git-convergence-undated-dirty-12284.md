**`gbrain doctor` no longer reports a checkout as converged when it did not date all of its uncommitted changes.**

### Fixed
- **`git_convergence` and the dirty-path cap** — The check dates only the first 200 uncommitted changes of a checkout, in `git status` order, so a stale change past them left the checkout `ok` ("no unpushed commits or stale uncommitted changes"). The changes it did not date are now a bound of the check, like a git timeout or the checkout limit: with nothing else wrong the result is health unknown (`bound: "paths"`, `limit: 200`) and names the checkout and how many changes were not dated (`roots[].undated_dirty`); beside other findings it adds a "not every checkout was read" note and `exact: false`. 200 changes or fewer are dated as before. (#12284)
