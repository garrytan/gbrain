**Extract deterministic `attended` links across meeting and transcript pages on write and add a dry-run-first chunked backfill command.**

### Fixed
- Widen zero-LLM canonical `person --attended--> origin` extraction across `put_page`, `gbrain extract`, `gbrain sync`, and the Rust store so `meeting`, `transcript`, `conversation`, `call`, `source` transcript, and legacy meeting `note` pages resolve attendees from frontmatter (`attendees`, `participants`, `people`, `speakers`), Markdown attendee headers, neutral org qualifiers, and transcript speaker turns.
- Upgrade strict attendance identity resolution to match explicit slugs, declared `email` and `emails`, exact titles, frontmatter `aliases`, and `page_aliases` while refusing ambiguous single first names, duplicate identities, generic speaker labels, and negative qualifiers such as `(absent)` or `(declined)`.
- Add `gbrain repair backfill-attended` as a dry-run-first, keyset-paginated (`--batch-size`, `--limit`, `--after`) backfill lane that inserts missing `attended` edges in short per-batch transactions across inline and segmented pages without mutating page rows or files on disk.
