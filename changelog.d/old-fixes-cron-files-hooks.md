**Files in local storage no longer sit in a temporary folder that a restart empties, and removing gbrain takes out what gbrain put in and nothing of yours.**

<!-- behavior-change: local_storage_default_folder_13751 -->

### Fixed
- **Local file storage without a `localPath` now lives in the gbrain folder (`~/.gbrain/storage`).** It was `/tmp/gbrain-storage`, which many systems empty on a restart, originals taken out by `gbrain files redirect` included. The first command that opens the storage copies over what is still in the old folder, and the old folder stays. A backup includes the new folder. A `localPath` you set yourself is used as before. (#13751)
- **`gbrain autopilot --uninstall` no longer deletes your own cron lines.** A crontab line that only pauses, resumes, checks or retries autopilot (`gbrain autopilot pause`, `--status`, `--retry-global` and so on) counted as an autopilot install and was removed with it. A line with one of those words is yours now, for `--status` and `--install` too. (#12798)
- **`gbrain setup claude-code --remove`, `gbrain setup codex --remove` and `gbrain bootstrap uninstall` also take out the agent-policy hooks.** They stayed behind and kept asking gbrain before tool calls. Only the hooks of this gbrain folder go; another brain's hooks and your own stay. They also stay while another connection uses the same brain, and while the brain enforces your policy: turn that off with `gbrain policy enforce advisory` first. (#13626)
- **`gbrain files sync` no longer uploads the small `.redirect.yaml` files** that `gbrain files redirect` leaves in place of a file already in storage. (#12648)

Contributed by @DaCal90
