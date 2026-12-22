---
important: data-loss
---
**Preserve typed `## Links` fence edges and dates across target renames and recovery-window soft-deletes.**

### Fixed
- Resolve `## Links` fence targets through `slug_aliases` and recovery-window soft-deleted rows with live-exact precedence, deduplicating alias and canonical rows before upsert so PostgreSQL never raises `SQLSTATE 21000`.
- Coalesce renamed alias rows in `add_link`, remove matching alias and canonical rows accurately in `remove_link`, and enforce remote visibility checks on the resolved canonical target.
- Under `GBRAIN_ENFORCED_MEMBER`, `link` and `unlink` follow a renamed page's old slug before the read check, and refuse a page the member can't read and a missing page with the same answer.
- Exclude soft-deleted endpoints from single-value previews and `doctor` edge-validity stats, and refresh `link_relationships` whenever a soft-deleted page is restored or revived on sync.
- Extend `liveSlugAliases` in automatic link preparation and source link reconciliation to policy-admitted cross-source qualified links while preserving non-federated and archived-source isolation.
