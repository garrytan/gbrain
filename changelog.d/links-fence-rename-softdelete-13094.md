---
important: data-loss
---
**Preserve typed `## Links` fence edges and dates across target renames and recovery-window soft-deletes.**

### Fixed
- Keep a `## Links` row's stored link and dates after its target is renamed, merged or soft-deleted, even though the row still has the old name. A row newly written under an old name makes no link, because another page may have used that name in between. Give it the page's current name instead. The same goes for a link an earlier version already dropped, which `add_link` also restores.
- Resolve targets with live-exact precedence, deduplicating alias and canonical rows before upsert so PostgreSQL never raises `SQLSTATE 21000`.
- Keep every dated period when a page has one row under a target's old name and another under its new one. All their dates are stored, and the note comes from the current-name row even while the target is deleted.
- Retire the redirect under a slug whenever a write, sync or file import brings back the deleted page there, so deleting that page later never moves its links to another page.
- Fold an old-name row into the current one in `add_link` only when nothing it states is lost, remove a target's current-name and old-name rows together in `remove_link` (given an old name, it removes only the rows written under that name), and enforce remote visibility checks on the resolved canonical target.
- Under `GBRAIN_ENFORCED_MEMBER`, `link` and `unlink` check the page an old slug now leads to, and refuse a page the member can't read and a missing page with the same answer. On a managed brain they check again when the write is saved, so a page hidden, renamed or merged in between is not changed or named.
- Exclude soft-deleted endpoints from single-value previews and `doctor` edge-validity stats, and refresh `link_relationships` whenever a soft-deleted page is restored or revived on sync.
- Extend `liveSlugAliases` in automatic link preparation and source link reconciliation to policy-admitted cross-source qualified links while preserving non-federated and archived-source isolation.
