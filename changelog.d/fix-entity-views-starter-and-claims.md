**Starter MCP sessions now expose `find_conflicts` and `entity_timeline`, and deterministic conflict and timeline extraction catches dated updates, subject-position role flips, sign reversals, and heading-scoped notes without false positives on co-mentioned entities.**

### Fixed
- `find_conflicts` and `entity_timeline` now join the default `starter` MCP surface (with `source_id` and `limit` kept callable while staying under the 25,000-character starter tool budget), and MCP initialize instructions include a one-line pointer to both tools whenever they are callable.
- Deterministic claim extraction (`find_conflicts` and pinned-question contradictions) now ignores inline and leading temporal adverbs (`now`, `currently`, `recently`, `today`, `still`, `previously`, `formerly`) when building attribute keys so dated updates match their baseline claims.
- Subject-position role statements (`Alice Example is CEO of Acme`, `Alice Example became CTO`, `Acme's CEO is Bob Example`), numeric polarity reversals (`+12%` vs `-12%`), and common relocation and verb paraphrases (`based in`, `headquartered in`, `moved to`, `relocated to`, `manufactures`/`produces`/`makes`) now match across phrasings without flagging compatible notes or co-mentioned entities.
- Enclosing Markdown section headings now supply entity context for pronoun or subject-omitted paragraphs and timeline rows under that heading when no competing subject overrides it, while keeping immutable paragraph IDs (`<slug>#p-<12hex>`) unchanged.

<!-- behavior-change: entity_views_starter_and_claims_gst4628 -->
