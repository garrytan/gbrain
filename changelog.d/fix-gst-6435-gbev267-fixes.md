**Fix five GBEV-267 retrieval, trust-framing, and MCP contract issues across instructions, transcript quoting, soft-delete hints, keyword fallback, and tool descriptions.**

### Fixed
- Added the Clause 5 simple-lookup stop rule to MCP initialize instructions so agents answer and stop once a canonical page directly resolves a lookup while keeping the governing rule inside the 2,048-character harness read ceiling.
- Exempted scalar ISO timestamps, UUIDs, numbers, booleans, digests, and closed frontmatter enums from redundant per-field 117-byte transcript banners and emitted a compact top-level quoted-sources notice on quoted search and query arrays while preserving full prompt-injection fencing on all untrusted titles, prose, tags, conversation excerpts, and external content.
- Verified caller-visible soft-deleted tombstones across all read-eligibility, privacy, source-scope, and rederive gates before emitting an `include_deleted` retry hint on `page_not_found`, omitting dead retries when no accessible tombstone exists.
- Labeled keyword-only low-score matches as `weak_keyword` instead of `weak_semantic` when vector search did not run and capped low-score OR-relaxed keyword noise floods without regressing exact or alias-matched hits.
- Filtered static MCP tool cross-references through the session's callable tool predicate in `buildToolDefs` so restricted or surface-narrowed sessions never advertise uncallable tools.
