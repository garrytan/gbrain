**Compact OpenClaw `<relevant_skills>` blocks to <=150 tokens and fix hub reference indexing and short-turn recall in the skill resolver.**

<!-- behavior-change: skill_resolver_v2_hubs_compact_block -->

### Fixed
- Compacted OpenClaw `<relevant_skills>` blocks (shorter untrusted-data header and load lines, duplicate `name` omitted when equal to `id`, and adaptive per-line summary budgeting) so 3-skill blocks stay within 150 tokens while preserving exact loadable `SKILL.md` paths and untrusted-data framing.
- Indexed symlink-confined `references/*.md` child documents inside skill folders (YAML frontmatter and plain Markdown headings/triggers/lead prose, depth 1, up to 64 files per skill), wired them into stat-tier freshness checks and `--from-json --dir` merges, and raised per-skill bounds from 4 KB / 64 triggers to 12 KB / 256 triggers and 256 routing rows.
- Upgraded the keyless local BM25F ranker to v2 (`gbrain-skill-lex-v2` with CamelCase splitting, consonant undoubling, silent-e normalization, and one-way conversational intent expansions; triggers and routing indexed in both D and T variants; non-empty field-length averages with sub-linear long-field dampening) to resolve short-turn recall cliffs and large hub length dilution while keeping warm latency well under 25 ms and low false-suggestion rates on no-skill turns.
- Added automatic stale detection (`ranker_changed`) and background rebuilds on `skill_index_incompatible` in the hook lane when upgrading from v1 skill indexes.
