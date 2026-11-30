**Ten small fixes reported by the community: bad flags and inputs are refused instead of ignored, a failed doctor scan no longer reads as healthy, WSL2 checkouts with negative inodes work, and a few docs gaps are closed.**

### Fixed
- `extraction_pending` refuses an `include` that is neither a string nor a list (for example `17`) with `invalid_params` instead of quietly returning the default lists. Reported and first fixed by @Masashi-Ono0611 (#10727).
- `gbrain trust backfill --repair-unknown-markers --source` with no source id refuses with exit 2 instead of previewing every source. Reported and first fixed by @Masashi-Ono0611 (#10728).
- `gbrain doctor`'s `scraper_junk_pages` check reports `warn` with the error when its page scan fails, instead of `ok`. Reported by @Masashi-Ono0611 (#10729).
- `gbrain sources add` and the other checkout-ownership paths accept the negative signed inode WSL2 VirtioFS reports over NTFS, instead of refusing GBrain's own fresh reservation with `recovery_required`. Reported by @shawnholt, first fixed by @Masashi-Ono0611 (#10737).
- `gbrain sources set-path <id> <path> --dry-run` on a source the lifecycle does not manage now previews the change and leaves `local_path` alone; before, it applied it. Reported by @calebhicks, first fixed by @Masashi-Ono0611 (#10769).
- A schema pack that declares one link verb for several page-type pairs keeps every rule: resolving the pack no longer drops all but the first, so the others infer their verb again. A child pack that declares a verb still replaces every parent rule for it, and the undeclared-verb hint names each verb once. Reported and first fixed by @Vyacheslav-Zakharov (#10773).
- Skill catalogs built for Claude Code from a directory list only the `<name>/SKILL.md` entries Claude's Skill tool can load, not nested copies inside a checkout (test fixtures, disabled skills); status checks read the source the same way. Other harnesses keep recursive discovery. Reported and first fixed by @javieraldape (#9559, #9650).

### Added
- `voyage:voyage-multimodal-3.5` is accepted for image embeddings (same endpoint, 1024 dimensions and list price as `voyage-multimodal-3`); some Voyage endpoints serve only 3.5. Contributed by @comtihon (#9877).

### Documentation
- `gbrain config set mcp.instructions` now says the text is appended after the generated contract and that Claude Code shows only the first 4,096 characters by default, and the guides give the current Claude Code limit. Reported by @ikatsura, first fixed by @Masashi-Ono0611 (#10750).
- The OpenClaw guide explains how to install Retrieval Reflex when the agent workspace sits inside a Git checkout. Contributed by @codingfeng-fufu (#9873).
