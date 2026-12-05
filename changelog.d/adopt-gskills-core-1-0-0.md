**Adopted the shared `@gskills/core@1.0.0` package for skill routing, dormancy tracking, and optimizer safety checks, removing duplicated internal implementations while keeping all CLI and on-disk formats compatible.**

### Changed
- Replaced duplicated skill-resolver, hook-lane, dormancy, safety-gate, and optimization-memory internals with thin host wrappers over the pinned `@gskills/core@1.0.0` release package, preserving `index.bin` v3, `receipt.json`, `router-spend.json`, `skill-surfaced.json`, and engine-free execution.
- Stamped `GSKILLS_CORE_ROUTER=1` on wired Claude Code and Codex skill-resolver hooks so hosts can coexist cleanly across carriers.
- Bumped the OpenClaw skill-resolver plugin to code version 18 (preserving v17 asynchronous worker reload) to record verified non-automated skill activations into `skill-activated.json` alongside `skill-surfaced.json`, and updated `gbrain skills candidates` to treat recently activated skills as active and fail closed if the activation record is unreadable.
- Mapped `bundled_content_changed`, `picker_prompt_changed`, and `tokenizer_changed` stale reasons in the OpenClaw worker rebuild classifier.
