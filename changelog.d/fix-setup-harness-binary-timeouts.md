**The setup harness-binary CLI tests get time budgets that match their PGlite spawns.**

### Fixed
- `test/setup-harness-binary.test.ts` ran up to four spawned `gbrain setup` commands in one 60 s test, each cold-starting a PGlite brain; it was killed by the time limit on a busy runner. The combined Claude Code and Codex cases are now separate tests and every CLI test in the file has a 120 s limit.
