---
important: data-loss
---
**`--dry-run` no longer runs the real command: every gbrain command without a preview now refuses the flag before it does anything (#13431).**

### Fixed
- `gbrain auth revoke <name> --dry-run` revoked the token, `gbrain auth create <name> --dry-run` created one, `gbrain config unset <key> --dry-run` removed the key, `gbrain bootstrap uninstall --delete-brain --yes --dry-run` deleted the brain folder, and `gbrain frontmatter install-hook --dry-run` installed the hook. Each of these, and every other command form that never read the flag, now stops with exit code 2 before it opens a file or a database, and the error says what to run instead.
- One table decides which forms preview, and a form that is not in it refuses, so a new subcommand can no longer accept `--dry-run` and ignore it.
- `--dry_run`, `-dry-run` and a pasted long dash (`—dry-run`), which were dropped without a word, are refused as misspellings.
- A `--dry-run` after a bare `--` is refused with advice to move it (`gbrain files clean <dir> --yes -- --dry-run` deleted files), and one that follows another flag is no longer taken as that flag's value (`gbrain git commit-push -m --dry-run -- notes.md` committed), with or without a `--help` later in the line. `gbrain git commit-push -m --dry-run=true` committed as well, and is now refused.
- `gbrain reindex --synopsis --yes`, `gbrain reindex --segmented --apply` and `gbrain calibration --undo-wave … --regenerate` refuse `--dry-run`, which they never read. `gbrain autopilot install --dry-run` previews like `--install`.
- A command pasted with its `# comment` on macOS, where zsh passes the comment on, is judged without it. A `--dry-run` in the comment stops nothing, and a preview such as `gbrain db-repair --dry-run # add --yes to repair` stays a preview.
- A `--help` in the line no longer lets such a command through (`gbrain connectors logout chatgpt --dry-run --help` removed the saved sign-in). It is refused too, so ask for help without `--dry-run`.
- `gbrain sources restore <id> --dry-run` refuses on a brain without managed writes, where it has no preview.

### What to do
- **Until you upgrade, don't add `--dry-run` to a command to be safe.** Check the command's `--help` first. These have no preview, so look before you run them: `gbrain auth list` shows the tokens, and a copy of `~/.gbrain/config.json` keeps a value that `gbrain config unset` removes. `gbrain bootstrap uninstall --delete-brain --yes` deletes the brain, with or without `--dry-run`: leave out `--delete-brain` to keep it.
- **If you already ran one of them with `--dry-run`, it really ran.** Remove a token that `auth create` made with `gbrain auth revoke <name>`, create a new one in place of a token that was revoked and give it to the clients that used the old one, set a removed key again with `gbrain config set <key> <value>`, and start a paused autopilot with `gbrain autopilot resume`.
- **After you upgrade,** the refusal names the forms that do preview. To run the command for real, leave out `--dry-run`.

<!-- behavior-change: dry_run_refused_without_preview_13431 -->

Contributed by @DaCal90.
