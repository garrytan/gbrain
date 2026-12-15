---
kind: default
---
Frontmatter supersedes and superseded_by fields now create deterministic supersedes graph links by default on every page type without requiring a custom schema pack or any model call. A page declaring supersedes links from itself to the older target, and a page declaring superseded_by links from the newer target to itself while preserving the declaring page as origin_page_id. Resolution matches exact same-source slugs and rename aliases only, without retirement redirection or fuzzy title matching, and self-supersession, cross-source supersession, and links from broader-audience pages to private, reader-restricted, or folder-restricted targets fail closed. Existing historical pages are not backfilled automatically and gain edges only when written or reconciled.
