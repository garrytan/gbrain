---
important: data-loss
---
<!-- behavior-change: preserve_frontmatter_body_writes_13043 -->
**Ordinary body-only and targeted page writes now preserve raw YAML frontmatter comments, formatting, precision-sensitive scalars, empty blocks, and LF or CRLF line endings.**

### Fixed
- Preserved raw YAML frontmatter bytes on matched-file body-only writes (`remember`, `add_timeline_entry`, `takes_add`, `append_page`, `forget`, and unmanaged `writePageThrough`) so comments, quoting, leading zeros, trailing decimal zeros, bare dates, integers above `2^53`, empty frontmatter blocks, and LF or CRLF line endings survive every write (#13043).
- Spliced only changed, added, or removed top-level YAML keys on targeted frontmatter updates (`edit_page`, `put_page`, `put_pages`, staged uploads, `capture`, `append_page`, `add_tag`, and `remove_tag`)—including non-strict YAML readable by `parseMarkdown`—with fail-closed round-trip verification while keeping untouched lines verbatim (#13043).
- Unified `frontmatterDriftWrite` onto the same envelope and CRLF-preserving splicer, updated strict Git landed-replay recognition and `#8896` committed-HEAD verification so committed raw frontmatter does not trigger body-link redaction while uncommitted secrets remain scanned, and aligned async Git effect hash checks with prepared file bytes (#13043).
