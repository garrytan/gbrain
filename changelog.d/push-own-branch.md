**An unfinished draft on a branch of your own no longer ends up on `main`.**

<!-- behavior-change: sources_push_own_branch_13529 -->

### Fixed
- **`gbrain sources push` pushes to the branch you are on, or not at all.** In a workspace cloned from its remote it put the work of every branch on the remote's default branch, and the Stop hook runs the same command by itself after each turn. So a draft on a branch you had made to try something could reach `main`, and from there everyone who pulls it. Now it goes to the branch's own upstream on `origin`. When `origin` doesn't have that branch, when your branch follows another one or none, and so was never published itself, nothing is committed or pushed, and the answer, or the next prompt after a hook's push, says so and how to publish it: once with `gbrain sources push --path <folder> --branch <branch>`, later pushes then follow by themselves. The same goes for a detached HEAD, and for a branch that was deleted on `origin`: it is not made again. `gbrain sources pull` reads the same branch, so two machines on one branch get each other's work. `--branch main` still puts the work on `main`. In a cloud session, whose machine is removed with everything on it, a new branch is published under its own name instead, and the session start says that the work is there and not on `main`. If somebody checks out another branch while a push runs, nothing of that branch goes along. This concerns workspaces that gbrain doesn't manage; page writes of a managed brain take another way.

Contributed by @DaCal90
