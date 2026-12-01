**Pinned answers now cite paragraphs and flag sentences that newer notes contradict, and two new views list where your notes disagree about an entity and its dated history.**

### Added
- `gbrain conflicts <slug>` (MCP `find_conflicts`) lists each attribute of an entity that your notes and facts give more than one value, such as the city a company builds in, newest value first. Every value carries its citations (the page and paragraph id, or the fact id), the event time and a quote. It makes no model call and adds nothing to writes.
- `gbrain entity-timeline <slug>` (MCP `entity_timeline`) lists an entity's timeline entries and dated facts, oldest first, with a citation for each and superseded or ended facts marked.
- A pinned answer sentence reads stale with the new reason `contradicted` when a page in its scope changed after the answer, or a newer fact, states another value for something the sentence states. The sentence lists up to three conflicting citations in `conflicts`, the receipt counts these sentences in `sentences.contradicted`, and the next refresh recomputes the answer in full. A newer note that repeats the cited value, or says something unrelated, flags nothing.

### Changed
- A pinned answer now cites the paragraph it used rather than the whole page. An edit to another paragraph of the same page leaves the sentence fresh, while an edit to the cited paragraph, or to the page's frontmatter, type or slug, still makes it stale. Answers written before this release cite whole pages until their next refresh.

<!-- behavior-change: pinned_paragraph_contradictions_gst4444 -->
