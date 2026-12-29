---
kind: action
---
`--exclude`, `--check-only` and `--cost-estimate` are refused (exit 2, before anything runs) on every gbrain command that never read them. Until now `gbrain upgrade --check-only`, `gbrain sync --check-only` and others accepted the flag, ignored it and did the full run. If one of your scripts passes such a flag, it now stops with an error: remove the flag, because it never had an effect. `gbrain import --exclude <glob>` is now honored, so files it names are no longer imported. Pages an earlier import created from such files stay until you delete them.
