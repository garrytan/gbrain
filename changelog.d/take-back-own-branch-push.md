---
important: data-loss
---
**Notes from a cloud session are pushed again in every case: `gbrain sources push` puts the work on the default branch, as it did in 0.60.897.0.**

### Fixed
- 0.60.898.0 changed `gbrain sources push`, and the push the session hooks start, to go to the branch that is checked out (#15145). After some ordinary Git steps in a cloud session the notes then went nowhere, and they were gone when the cloud machine was removed: after somebody's branch was checked out without an upstream, after the session's own branch was squash-merged and deleted, after a page over the scan limit came in with `main`, and after a new cloud workspace was set up on a branch nobody merged. That change is taken back.
- What returns with it: the work of **whatever branch is checked out** goes to the remote's default branch. A draft on a branch you made to try something reaches `main` with the next push. `gbrain sources push --path <folder> --branch <branch>` sends it to another branch.
- The code `push_branch_unpublished` and the notices about an unpublished branch are gone. 0.60.898.0 never became Stable.

<!-- behavior-change: sources_push_default_branch_again_15145 -->
