---
bump: patch
---

**Harden frontmatter parsing, entity and link resolution, markdown sections, timeline ordering, code chunking, doctor checks, and CLI flag handling across 18 community-reported edge cases.**

### Fixed
- Restrict bare `source` frontmatter values to exact lookups while keeping the `historical` cache flag distinct in `makeResolver` (#11576).
- Widen `gbrain recall --today` west of UTC to include UTC-midnight day-only facts dated today while filtering out prior-evening timed facts (#11792).
- Support `HOME=/` in `home_dir_in_worktree` and evaluate `~/.gbrain/.gitignore` rules in order so later negated rules invalidate earlier wildcards (#11779, #11972).
- Preserve YAML frontmatter integers outside `Number.MAX_SAFE_INTEGER` as exact digit strings across round-trips and replace lone UTF-16 surrogates with U+FFFD (#11920, #11929).
- Allow explicit single-word entity basenames in `remember` and strip `.md` and `.mdx` suffixes during entity reference resolution (#12451, #12452).
- Preserve literal leading hashes in parsed Markdown section headings while keeping stripped-ATX selector fallback, and refuse `create_if_missing` section appends inside unclosed code fences (#12887, #12902).
- Reject empty or whitespace-only `source_id` values in `sync_brain`, `get_skill`, and v2 `list_skills`, and reject schema version 2 selectors on legacy skill lookups (#12904, #12905).
- Parse loose calendar-only dates directly into UTC calendar days so host timezones and DST spring-forward midnights do not shift dates (#11601).
- Default single-bullet and same-date timelines to newest-first order and insert same-day bullets above existing entries on descending timelines (#11787).
- Keep class-owned text outside nested definitions in code-chunker parent chunks via `textOutside` (#12309).
- Quote the durability pull wrapper path with `shq`, escape crontab percent signs, and single-quote the wrapper log path (#12581).
- Widen `slug_path_mismatch` candidate selection to catch renamed plain-slug pages while skipping matching `.mdx` and code paths (#12901).
- Validate `--max-turns` and `--timeout-ms` in `gbrain agent run` as positive safe integers (#12979).
- Normalize unversioned `.supabase` mirror prefixes for current-directory and relative paths while blocking traversal and v2 dot prefixes (#12984).
