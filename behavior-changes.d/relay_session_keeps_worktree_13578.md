---
kind: breaking
exception: data-loss
---
Relay v2 session_start (gbrain relay session start --branch or --rel-subdir) now refuses workspace options its target cannot apply, with target_capability_unsupported, and starts no session. A worker used to answer ok, ignore the branch, folder or worktree you asked for, and let the agent edit your registered checkout. Register the folder or worktree with gbrain relay worker repo add on that machine and pass its repo_handle; a start with the handle alone works as before. Also, when a session is handed back to a machine it was on before, the worktree it left there is no longer deleted; the new one is made beside it as relay-worktrees/<session_id>.epoch-<n>. GBrain does not delete these folders, so remove the old ones when you no longer need them.
