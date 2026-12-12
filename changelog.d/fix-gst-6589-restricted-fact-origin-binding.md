---
important: security
---

**Newly derived facts from existing access-restricted pages now stay bound to their origin page instead of leaking onto open pages.**

### Fixed
- Keep newly extracted facts from existing pages restricted by folder rules, exact page rules, pending folder coverage, or readable_by frontmatter private and bound to their restricted origin page across writable Git, DB-only, read-only mirror, segmented, and managed extraction paths. This forward-only containment stops remote owner credentials with owner_reads_restricted off from reading newly derived cross-entity or unattributed facts from restricted pages, without altering historical rows, deleting data, hiding ordinary private owner facts, or expanding member access.
