---
kind: fix
---
Ordinary body-only writes (remember, add_timeline_entry, takes_add, append_page, and forget) and targeted frontmatter edits on Git-backed and unmanaged brains now preserve existing raw YAML frontmatter comments, quoting, leading zeros, trailing decimal zeros, bare ISO dates, integers above 2^53, empty frontmatter blocks, and LF or CRLF line endings instead of rewriting frontmatter through js-yaml.
