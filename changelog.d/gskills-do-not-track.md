**`DO_NOT_TRACK=1` turns off the usage counts and nothing else: `gbrain setup` now adds GSkills on a new install there too.**

### Fixed
- With `DO_NOT_TRACK=1` in the environment or in a shell profile, or with `GBRAIN_TELEMETRY=off` in the environment, `gbrain setup claude-code` and `gbrain setup codex` didn't see that an install was new. The person got one line offering GSkills and no skills. Now the skills are added as on any new install. The usage counts of both programs stay off, without a notice or a question, also when the variable is gone later. `--no-gskills` still leaves the skills out.
