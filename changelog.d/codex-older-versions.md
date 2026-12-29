**Codex versions before 0.169 start without a warning or an error after `gbrain setup codex`.**

### Fixed
- 0.60.894.0 wrote a setting into Codex's config that only Codex 0.169 and newer know. An older Codex warned about it at every start, and with `--strict-config` it didn't start at all. `gbrain setup codex` and `gbrain post-upgrade` now check the installed Codex first: an older one doesn't get the setting, and a line gbrain already wrote is taken out again. A value you set yourself stays.
- If you later update such a Codex to 0.180 or newer, run `gbrain setup codex` once, so Codex starts gbrain with the session.
