---
important: data-loss
---
**Two hosts syncing one classic source into the same brain can now sync after an amended or force-pushed history again, and a refused host still prints why its pull failed.**

### Fixed

- When two or more hosts sync one classic source into the same brain without managed writes, a host that publishes a history rewrite (an amend and force-push, a new commit on top of a force-push, a shallow-clone force-push, a prescribed `gbrain sources reset-upstream`, or a behind host pulling a rewrite after fetching the old commit) now syncs via the tree-to-tree delta instead of refusing with `behind_other_host`. The guard still refuses checkouts that went back, rewrote locally without publishing, switched to another published branch, stayed behind or on replaced history, or ran with `--no-pull` or a failed pull after a rewrite was undone. (#13599)
- When `behind_other_host` refuses a sync whose own pull failed, gbrain now still prints the local pull-failure diagnosis (`[upstream_rewritten]` with the `gbrain sources reset-upstream` command and a notice that the checkout syncs nothing, without modifying the syncing host's stored upstream baseline or observation, plus `pull_blocked_local_changes` and `gbrain repair url-clone-fences` for dirty owned URL clones). The dream cycle also surfaces `pull_blocked` on refused runs for dirty owned clones. (#13599)

Contributed by @DaCal90.
