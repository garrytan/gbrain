---
important: regression
---

**Recall now captures frontmatter `supersedes` links on the `gbrain-base` schema pack and packs that extend it, promotes live canonical superseding pages ahead of stale records, and surfaces supersession metadata in structured results.**

### Fixed
- Declare `supersedes` in the bundled `gbrain-base` schema pack so `add_link` accepts `link_type: "supersedes"` on default brains without custom pack overrides.
- Map frontmatter `supersedes` entries to outgoing `supersedes` links in `FRONTMATTER_LINK_MAP`, guard against frontmatter self-supersession edges, and resolve NFD or mixed-case Unicode slug references to stored NFC slugs across link extraction and company-brain verification.
- Run policy-scoped supersession downrank and bounded, cycle-safe, same-source canonical superseder promotion in `recall`, stripping self-edges and failing closed whenever a superseding page is unreadable, private, member-restricted, owner-private, quarantined, or archived.
- Preserve `superseded`, `superseded_by`, and `superseded_claim` on superseded `recall` result rows without altering the key shape of non-superseded results.
