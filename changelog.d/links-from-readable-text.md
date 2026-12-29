---
important: security
---
**Links, their context and mentions now come only from the text a page's readers get.**

<!-- behavior-change: links_from_readable_text -->

### Fixed
- A link or mention inside a private or withdrawn fact, or in the takes table, no longer becomes a graph link, and its words are no longer kept as the context of one. Links in open facts and in the rest of the page stay.
- Your own graph loses those links too. The facts and takes themselves are unchanged, and you find them as before.
- Links already stored are rebuilt by the next background pass over stale pages; `gbrain extract --stale` does it at once.
- `context_pack` opens with the always-loaded pages of `default` only for a connection that reads `default`.
- `get_ingest_log` no longer cuts a reference such as "Q3 / Q4 roadmap" for a remote reader.

Contributed by @Kkkkkuro.
