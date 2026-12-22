---
kind: breaking
exception: data-loss
---
`--dry-run` is now refused (exit 2, before anything runs) on every gbrain command form that has no preview. Until now these commands accepted the flag, ignored it and did the real thing: `gbrain auth revoke`, `gbrain auth create`, `gbrain config unset`, `gbrain bootstrap uninstall --delete-brain --yes`, `gbrain frontmatter install-hook`, `gbrain db-repair --yes`, `gbrain autopilot pause` and others. If one of your scripts passes `--dry-run` to such a command, it now stops with an error: remove the flag to run the command for real, or use a form that previews, which the error or the command's `--help` names. If you relied on one of these commands to only preview, check what it changed. The misspelling `--dry_run` is refused too. Commands with a real preview, such as `gbrain sync --dry-run`, `gbrain embed --stale --dry-run` and `gbrain repair <kind> --dry-run`, work as before.
