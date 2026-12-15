---
important: security
---

**Atom extraction no longer overwrites owner-curated atoms, widens restricted reader access, strips editorial metadata, or clones user-deleted tombstones.**

### Fixed
- Managed and unmanaged atom extraction now skip non-extractor curated and imported atoms during title matching and disambiguate around them on deterministic or legacy slug collisions, keeping owner-authored database records and access limits intact.
- Re-extracting an existing extractor-owned atom now monotonically preserves stricter visibility, privacy aliases, reader allowlists, pinned-question markers, lineage, and speaker or source locator metadata across managed admission, stale queued intents, and unmanaged generation publication.
- Page and transcript slug resolution now keep same-origin user-deleted tombstones on their original slug so extraction refuses revival rather than cloning deleted atoms under a disambiguated suffix.
