---
kind: fix
---
`gbrain sources push`, and the push the session hooks start, now go to the branch that is checked out. Before, work on any branch of a cloned workspace went to the remote's default branch. When `origin` doesn't have the branch, or HEAD is detached, nothing is committed or pushed and the answer says so (`push_branch_unpublished`, `git_detached_head`). Ask the user where the work belongs: `gbrain sources push --path <folder> --branch <branch>` publishes the branch once, and later pushes go there by themselves; `--branch main` puts it on `main`.
