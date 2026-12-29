---
important: security
---
**Removing a source now takes it out of every key that named it.**

<!-- behavior-change: removed_source_leaves_keys -->

### Fixed
- `gbrain sources remove`, `sources purge` and the cleanup of expired archives drop the removed source from every live token and OAuth client, and print each key they changed.
- A key that could write to the removed source, read nothing else, or whose two stored source lists disagree has no source left until you give it one: `gbrain auth rescope --token <name> --sources <ids>`.
- Keys are changed only when a source is removed from now on; `gbrain access check --token <name>` shows what a token reads, and `gbrain auth clients` the sources of each OAuth client.
- Binding a member to a personal source replaces a binding made for an earlier source of that name.
