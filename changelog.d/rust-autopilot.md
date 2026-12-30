**On the opt-in Rust engine `gbrain autopilot` keeps the brain up to date.**

### Added
- With `"engine": "rust-next"`, `gbrain autopilot` takes in what is new in your folders and at Google every five minutes, and saves your chats once an hour if `gbrain transcripts archive on` was run. `gbrain autopilot --install` starts it with the machine, and `--status`, `pause` and `resume` work as before. It has no upkeep at night yet.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers this command differently; it refused it before -->
