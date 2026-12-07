**Added the keyless, zero-AI `published-works` catalog connector and `gbrain works` CLI to index and link an owner's public videos, podcasts, essays, and blog posts.**

### Added
- Added the `published-works` connector source kind (`gbrain sources add <id> --kind published-works`) supporting YouTube channels and playlists, podcast RSS and Apple Podcasts iTunes lookup, blog RSS and Atom homepage discovery, optional `YOUTUBE_API_KEY` playlist history backfill, and best-effort public captions with zero LLM calls by default.
- Added the `gbrain works` CLI (alias `gbrain published-works`) with `feeds add|list|remove`, `add`, `refresh`, resumable SHA-256-checked `import` (`urls`, `jsonl`, `csv`), durable local `attach-transcript` (alias `transcript`), `confirm-role`, `adopt`, `remove`, `restore`, `list`, and `status`.
- Added strict cross-source frontmatter target resolution (`[[<source>:<slug>]]`) even when `link_resolution.cross_source` is disabled, outgoing `hosted_by`/`authored_by`/`features`/`discusses` linking gated on public non-restricted entities, and body-link suppression for external catalog prose.
- Added opt-in staged unmanaged-Git batch publication on `publishConnectorPage` so private, folder-restricted, private-fenced, and write-gate-held items commit zero bytes while accepted items commit in a single batch under an incarnation-verified lease.

<!-- behavior-change: published_works_connector_gst5495 -->
