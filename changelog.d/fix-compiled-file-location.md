---
important: security
---
**`gbrain compile-context` writes core memory and standing rules only to files that git leaves alone.**

### Fixed
- With `--include-core` or `--include-rules`, the command now makes sure that git ignores the file before it writes, and stops with exit code 2 when it can't be sure (#13523). Files it writes in full are added to `.git/info/exclude`, and it says so. `--target codex` needs an `AGENTS.md` that you ignore yourself. If you use these flags, treat this as a serious fix: upgrade to this release and run the command again.

<!-- behavior-change: compiled_file_location_13523 -->
