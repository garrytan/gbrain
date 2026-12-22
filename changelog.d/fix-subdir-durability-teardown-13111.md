**Clear enclosing-repository push hooks, credential wiring, and cron jobs when tearing down hardened subdirectory sources (#13111).**

### Fixed
- Resolved the enclosing Git repository root during durability teardown in `unhardenBrainRepo` and `teardownDeletedSourceDurability`, so `sources unharden`, `sources remove`, `sources purge`, trusted-local `sources_remove`, and unattended archive purges remove post-commit auto-push hooks and managed credential wiring installed at the repository root for subdirectory sources.
- Tracked hardened source registrations per repository in local Git config (`gbrain.durability.source` alongside `gbrain.sourceRoot`) via `src/core/brain-repo-durability-roots.ts` so removing one source keeps shared hooks and credentials active while another hardened source remains, including toplevel-before-subdir, subdir-before-toplevel, shared-directory, and legacy pre-fix layouts.
- Supported teardown after a hardened subdirectory has already been deleted from disk by walking up to the nearest existing ancestor repository and requiring verified local ownership before clearing hooks, credentials, config entries, or cron wrappers, preventing deleted nested repositories, broken symlinks, or relative paths from affecting unrelated repositories.
- Serialized hardening and teardown of one repository with a lock in its Git directory, so removing two sibling sources at once no longer leaves the push hook and stored token behind, and removing one source no longer strips a sibling that was being hardened at the same moment.
- Made teardown fail with a retryable error when Git cannot update its config, instead of reporting the credential removed while it stayed wired.
- Made teardown keep its ownership record and report an error when a hook, credential or cron read fails, instead of reporting success and forgetting who owned the wiring.
- Recorded the owning source before hardening turns on a hook, credential or scheduled pull, so an interrupted harden can always be undone.
- Cleared the push hook, credential and scheduled pull when a workspace source is removed after `gbrain bootstrap verify` changed its id.
- Kept `sources remove` stopping the scheduled pull on workspaces set up by older `gbrain bootstrap` versions, which have no ownership record.
- Stopped `gbrain bootstrap repo` from adding a whole-repository entry that no source owned.
- Removed the auto-push hook from every linked worktree when the repository uses a relative `core.hooksPath`.
- Left the user's crontab unchanged when `crontab -l` fails, and otherwise changed only gbrain's own line.
