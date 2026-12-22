**Autopilot setup leaves your own cron jobs alone, and `gbrain files` no longer treats its pointers as files.**

### Fixed
- `gbrain autopilot --uninstall` no longer deletes your own crontab lines that run `gbrain autopilot pause`, `resume`, `status` or `--retry-global`, or that only name autopilot in an argument or comment. `--status` no longer reports those lines as an install, and `--install` no longer skips the install because of them (#12798). Contributed by @DaCal90.
- `gbrain autopilot --install` no longer replaces your whole crontab when `crontab -l` fails. It now stops with the reason and leaves the crontab unchanged. `--uninstall` says when it could not read or change the crontab instead of reporting success.
- `gbrain files sync` no longer uploads `.redirect.yaml` pointers as attachments. `gbrain files restore` follows a pointer that an older version made to another pointer, so one run brings back the original file (#12648). Contributed by @DaCal90.
