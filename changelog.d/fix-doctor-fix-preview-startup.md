**`gbrain doctor --fix --dry-run` now reports pending database migrations instead of applying them at startup.**

### Fixed
- Previewing fixes leaves the schema and retired managed markers in place. Running `doctor --fix` without `--dry-run` still runs normal startup and applies fixes. Contributed by @DaCal90 (#11592).
