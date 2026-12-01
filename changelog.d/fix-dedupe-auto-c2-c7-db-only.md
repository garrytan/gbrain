---
important: data-loss
---
**Person `gbrain dedupe auto --apply` now links valid C2 name variants, stops false C7 merges on shared role aliases and organization GitHub accounts, and keeps `--db-only` collapses strictly in the database.**

<!-- behavior-change: dedupe_auto_integrity_gst4595 -->

### Fixed
- Allow automatic C2 person links across sources when two pages share an exclusive email or phone and differ only by transliteration or spelling of the same full name, or share a given name with an explicit former or maiden surname in frontmatter or page text, while keeping unrelated full names and executive-assistant collisions held. Also avoid demoting cross-source pairs that share both an exclusive email and an uncontested account id to C6.
- Stop false same-source C7 person collapses when two pages share a tokenized or numbered role or household email (such as `team-*`, `support42@`, or `*.family*`), an off-list corporate alias alongside distinct personal mailboxes on the same domain, or a shared organization, release, team, or bot GitHub account.
- Keep database-store C7 collapses and undos strictly database-only on `--db-only` brains, non-git imported directories, and brains with `sync.write_through` disabled so retired Markdown files on disk are never rewritten and unbound directories are never auto-claimed as worktrees.
