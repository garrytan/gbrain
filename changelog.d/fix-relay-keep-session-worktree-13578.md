---
important: data-loss
---
<!-- behavior-change: relay_session_keeps_worktree_13578 -->
**Handing a Relay session back to a machine it was on before no longer deletes the work it left there.**

### Fixed
- `session_handoff` deleted the worktree an earlier visit had left on the destination (`relay-worktrees/<session_id>`), with any change, commit, tag or stash that had never left that machine. It is now moved beside the new worktree as `<session_id>.kept-<time>`. If it can't be moved, the handoff is refused and the session stays where it was. GBrain doesn't delete these copies, so remove them when you no longer need them.
- After a refused handoff, a session that had come from another machine went on in your registered checkout, without its own changes, and a second try handed over that checkout. Both now use the session's own worktree, and are refused if it no longer exists.
- `session_start` answered `ok` to `branch`, `rel_subdir` and `worktree` on a worker and then ignored them, so the agent edited your own checkout. It now refuses the options the target can't apply, names them, and says how to register the folder you want. (`gbrain relay session start --branch` and `--rel-subdir` go the same way.)
