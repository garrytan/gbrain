---
important: security
---

**Atom extraction no longer overwrites hand-curated private atoms or strips reader restrictions and source metadata on update.**

### Fixed
- Managed and unmanaged atom extraction now skip non-extractor curated atoms during case-insensitive title lookup and disambiguate around them on direct deterministic or legacy slug collisions, leaving owner-curated database atoms untouched.
- Managed atom admission, publication, and unmanaged generation updates now refuse non-extractor targets and monotonically preserve existing privacy labels, reader lists, pinned question markers, speaker attribution, and source anchors and hashes when re-extracting an existing atom.
