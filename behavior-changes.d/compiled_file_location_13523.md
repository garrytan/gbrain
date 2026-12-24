---
kind: breaking
exception: security
---
`gbrain compile-context` with `--include-core` or `--include-rules` (and the `codex-global` target) now writes only to a file that git ignores, and exits 2 otherwise. The files that `claude-code`, `openclaw` and `hermes` write in full are added to the repository's local `.git/info/exclude` when nothing ignores them yet, and the command says so. `codex` stops for an `AGENTS.md` that git doesn't ignore, also when you haven't committed it: use `--target claude-code` or `hermes`, or ignore the file yourself. If you use these flags, run the command again after upgrading (#13523).
