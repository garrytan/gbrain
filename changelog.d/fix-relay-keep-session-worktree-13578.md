---
important: data-loss
---
<!-- behavior-change: relay_session_keeps_worktree_13578 -->
**Handing a Relay session back to a machine it was on before no longer deletes the work it left there.**

### Fixed
- `session_handoff` deleted the worktree an earlier visit had left on the destination (`relay-worktrees/<session_id>`), with any change, commit, tag or stash that had never left that machine. It now stays, and the new worktree is made beside it as `<session_id>.epoch-<n>`. GBrain doesn't delete these folders, so remove the old ones when you no longer need them.
- After a refused handoff, a session that had come from another machine went on in your registered checkout, without its own changes, and a second try handed over that checkout. Both now use the session's own worktree. If that worktree or its record is gone, they are refused and only `transcript_only` still works.
- A message sent more than 30 seconds after a refused handoff never reached the session. It now starts the session again.
- A handoff that was aborted or replaced while its files were still being fetched could write over the worktree that replaced it.
- `transcript_only` to a machine without the registered repo took the session over and then could not start it. It is now refused first, and the session stays where it was.
- `session_start` answered `ok` to `branch`, `rel_subdir` and `worktree` on a worker and then ignored them, so the agent edited your own checkout. It now refuses the options the target can't apply, names them, and says how to register the folder you want. (`gbrain relay session start --branch` and `--rel-subdir` go the same way.)
