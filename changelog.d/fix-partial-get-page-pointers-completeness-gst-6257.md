**Preserve full-page proactive pointers after partial `get_page` reads and add a concise completeness cue on canonical registry pointers.**

### Fixed
- Ignore partial, filtered, sliced, or truncated `get_page` and `fetch` reads (`grep`, `section`, `lines`, `bytes`, `around_chunk_id`, `cursor`, `outline`, `window`, `none`, `#line=` anchors, and errored reads) in prior-context suppression so follow-up turns still deliver full-page proactive pointers while genuine full-page opens continue suppressing repeats (GST-6257).
- Add a concise single-line completeness cue to proactive pointer and volunteered-page blocks so models skip redundant child-page opens when a full opened canonical registry already lists the complete answer, while staying explicit about partial or truncated reads (GST-6257).
