---
kind: fix
---
A claude-cli chat call whose claude process cannot start because Claude Code is updating itself (the spawn fails with ENOENT, "Executable not found in $PATH", or ENOEXEC) is now retried after pauses of 1, 2, 5 and 10 seconds instead of failing at once. Only a process that never started is retried, so no prompt runs twice. When claude is not installed at all, a call now fails after about 18 seconds instead of immediately. An abort or chat timeout still ends the call at once.
