---
important: data-loss
---
**Refused multi-host classic syncs now explain rewritten-history recovery and still report why the local pull failed.**

### Fixed

- When `behind_other_host` refuses a classic sync on a checkout whose `HEAD` does not contain the other host's synced bookmark, the guard stays strictly fail-closed (changes nothing, including after an amend, force-push, or `gbrain sources reset-upstream`). When the local pull succeeded or was skipped, it states clearly that the checkout needs the other host's commits or, if branch history was intentionally rewritten or reset, one `gbrain sync --full` run only on the checkout that already has the new history (including `--source <id>` for non-default sources). (#13599)
- When `behind_other_host` refuses a sync whose own pull failed, gbrain omits the `--full` hint (so a checkout stuck on old replaced history is never steered to overwrite the new history) and still prints the local pull-failure diagnosis (`[upstream_rewritten]` with the `gbrain sources reset-upstream` command and a notice that the checkout syncs nothing, without modifying the syncing host's stored upstream baseline or observation, plus `pull_blocked_local_changes` and `gbrain repair url-clone-fences` for dirty owned URL clones). The dream cycle propagates the actual pull outcome so `pull_blocked` and `upstream_refresh` reflect whether the pull actually failed. (#13599)

Contributed by @DaCal90.
