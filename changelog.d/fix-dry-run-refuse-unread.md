---
important: data-loss
---
**`--dry-run` no longer runs the real command: every gbrain command without a preview now refuses the flag before it does anything (#13431).**

### Fixed
- `gbrain auth revoke <name> --dry-run` revoked the token, `gbrain auth create <name> --dry-run` created one, `gbrain config unset <key> --dry-run` removed the key, `gbrain bootstrap uninstall --delete-brain --yes --dry-run` deleted the brain folder, and `gbrain frontmatter install-hook --dry-run` installed the hook. Each of these, and every other command form that never read the flag, now stops with exit code 2 before it opens a file or a database, and the error says what to run instead.
- One table decides which forms preview, and a form that is not in it refuses, so a new subcommand can no longer accept `--dry-run` and ignore it.
- `--dry_run`, `-dry-run` and a pasted long dash (`—dry-run`), which were dropped without a word, are refused as misspellings.
- A `--dry-run` after a bare `--` is refused with advice to move it (`gbrain files clean <dir> --yes -- --dry-run` deleted files), and one that follows another flag is no longer taken as that flag's value (`gbrain git commit-push -m --dry-run -- notes.md` committed). `gbrain git commit-push -m --dry-run=true` committed as well, and is now refused.
- `gbrain reindex --synopsis --yes`, `gbrain reindex --segmented --apply` and `gbrain calibration --undo-wave … --regenerate` refuse `--dry-run`, which they never read. `gbrain autopilot install --dry-run` previews like `--install`.
- `gbrain sources restore <id> --dry-run` refuses on a brain without managed writes, where it has no preview.

<!-- behavior-change: dry_run_refused_without_preview_13431 -->

Contributed by @DaCal90.
