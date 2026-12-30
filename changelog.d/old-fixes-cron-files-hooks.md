**Removing gbrain now takes out what gbrain put in, and nothing of yours.**

### Fixed
- **`gbrain autopilot --uninstall` no longer deletes your own cron lines.** A crontab line that only pauses, resumes, checks or retries autopilot (`gbrain autopilot pause`, `--status`, `--retry-global` and so on) counted as an autopilot install and was removed with it. Only lines that start autopilot count now, for `--status` and `--install` too. (#12798)
- **`gbrain setup claude-code --remove`, `gbrain setup codex --remove` and `gbrain bootstrap uninstall` also take out the agent-policy hooks.** They stayed behind and kept asking gbrain before tool calls. Only the hooks of this gbrain folder go; another brain's hooks and your own stay. They also stay while another connection uses the same brain, and while the brain enforces your policy: turn that off with `gbrain policy enforce advisory` first. (#13626)
- **`gbrain files sync` no longer uploads the small `.redirect.yaml` files** that `gbrain files redirect` leaves in place of a file already in storage. (#12648)
