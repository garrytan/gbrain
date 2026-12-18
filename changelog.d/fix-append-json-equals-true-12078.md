**`gbrain append` accepts `--json=true`, the agent contract's JSON spelling, instead of refusing it as an unknown flag.**

### Fixed
- **`gbrain append --json=true`** — `append` parses its own `--flag=value` forms, and its parser took only the bare `--json`, so `gbrain append <slug> --json=true` exited 2 with "unknown flag --json" and appended nothing, while every command whose arguments the CLI normalizes reads `--json=true` as `--json`. It now reads it the same way, as the `sources writer` and `schema add-type` parsers do; `--json=false` and other values are still refused. (#12078)
