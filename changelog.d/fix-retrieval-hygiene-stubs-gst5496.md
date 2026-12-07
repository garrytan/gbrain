**Search and query now fold more merged redirect stubs and down-rank unresolved redirect and thin contact-only stubs on topical queries.**

### Fixed
- Merged redirect stubs written with backtick slugs, bare path slugs, leading verbs, or two-sentence redirects now fold into their live targets during result-time collapse while preserving private-target redaction, `get_page`, `find_pages`, and exact-slug lookups.
- Targetless and unresolved merged redirect stubs now down-rank cleanly below real topical pages in both pre-rerank and post-identity-tier ranking passes without inflating reranked scores.
- Thin contact-only person stubs now down-rank below substantive pages on non-contact topical queries and no longer hijack rank 1 via sub-query alias hops while keeping `whois`, `entity`, exact-name, email, phone, contact-intent, and person-only type lookups intact.
