**`gbrain append` now accepts `--json=true` alongside `--json` while continuing to reject `--json=false` and other switch values.**

### Fixed
- **`gbrain append --json=true`** — `append` parses its own `--flag=value` tokens and previously matched only bare `--json`, causing `gbrain append <slug> --json=true` to exit 2 before writing. It now treats `--json=true` identically to `--json`, matching the rest of the CLI contract, and rejects `--json=false` or any other `--json=<value>` with an explicit switch-value usage error without echoing the value. (#12078; contributed by @Masashi-Ono0611 and @DaCal90)
