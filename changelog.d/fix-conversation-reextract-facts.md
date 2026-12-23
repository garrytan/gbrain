---
important: data-loss
---
**Extracting a conversation page again keeps the facts it should keep, leaves out what you forgot, and doesn't charge for a renamed page.**

### Fixed
- When a conversation page is edited and the new extraction returns only claims that were forgotten, purged or replaced, the page keeps its other facts. Before, they were all retired and nothing took their place. An answer with at least one new fact still replaces the earlier ones.
- Renaming or moving a conversation page no longer makes GBrain send it to the model again. Pages renamed before this release count as done too, and `gbrain doctor` no longer lists them as waiting.
- Extracting a conversation page again follows `forget` and `purge` more strictly, and so does remembering a purged claim. The [memory guide](../docs/guides/memory-boundaries.md#purge) says what each one covers.
