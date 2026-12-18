---
important: security
---

**Keyword search matches page titles by prefix, honors absent type filters, and keeps local member previews world-only for facts.**

### Fixed
- `gbrain search --match keyword` and keyword-mode MCP `search` now include a bounded page title-prefix candidate arm backed by `idx_pages_trgm`, recovering pages whose identifying phrase appears only in `pages.title` and recurring-title targets without increasing global candidate cutoffs while enforcing source, type, date, visibility, reader, quarantine, deletion, archive, trust, and safe-chunk predicates inside SQL.
- Keyword-mode `search` no longer drops an explicit `types` filter when zero visible pages match the requested type, returning empty results alongside the available-types notice.
- Local CLI `--as <member>` previews now apply world-only fact visibility, held-fence redaction, and safe-chunk enforcement consistently with remote member reads across stdout and stderr, preserving owner and plain local CLI behavior.
