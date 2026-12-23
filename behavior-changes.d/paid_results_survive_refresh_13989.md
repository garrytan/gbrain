---
kind: fix
---
Dream synthesis, gbrain enrich, atoms and concept pages now check for a running gbrain sources refresh before they pay a model, because a refresh refuses every save to its checkout. They wait up to 10 minutes per run and otherwise leave the work for the next run; a refresh that needs a person is not waited for. A synthesis answer that was already paid for when a refresh began is kept and saved by the first run after the refresh, without another model call. While a refresh is in the way the synthesize phase ends with status warn and reason worktree_refreshing, and names how many answers it is keeping; it used to end with status fail. If it stays that way, run gbrain sources writer status <source>.
