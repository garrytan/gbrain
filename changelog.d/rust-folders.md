**The opt-in Rust engine follows new folders while it runs, and has `gbrain sources` and `gbrain sync`.**

### Added
- With `"engine": "rust-next"`, `gbrain sources add <id> --path <folder>` or `--url <https-url>` follows one more Git repository at once, without making the brain anew. Only the brain's owner reads it until `gbrain sources federate <id>`. Its commits stay on the machine unless you add `--push`.
- `gbrain sync` takes in what is new in the repositories and their remotes and returns once a search finds it. `gbrain sources list`, `status`, `archive`, `restore`, `federate` and `unfederate` work too.

### Changed
- A repository that can't be opened no longer keeps the Rust engine from starting. The others are read as before, and `gbrain sources status` and `gbrain sync` name the one that is gone. If an older copy takes its place, the brain keeps its pages and says `older_copy`, until you bring the newer commits there or add the folder again with `--older-copy`. Reported by @DaCal90.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers these commands differently; it refused them before -->
