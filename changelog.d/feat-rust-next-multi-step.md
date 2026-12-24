**The opt-in Rust engine now finds notes that use another name, and takes types and dates as plain arguments.** PostgreSQL and PGLite stay GBrain's engines.

### Added

- `gbrain query` and MCP `query` take `since` and `until` beside `types`. Without a query they list every page of those types and dates, newest first. Results say which day a page is about in `effective_date`.
- Whenever types or dates are given, the reply says how many pages they name, how many of those are in it, and what is in the way of the rest. `complete` is true only if all of them are there. `finished` says whether the search itself ran to its end.
- The engine doesn't guess types, dates or a list from the wording of a question, and it follows no links by itself. The agent reads the question, passes what it wants, and searches again if it needs a second step.
- A question that uses one name of a person or thing also finds the notes that use only another one. The other names come from the titles and `aliases` of pages the caller may read. A handle such as `"@alice"` in `aliases` works like any other name, with or without its `@`. Such a note is rated as if the question had used its name. Every second result is one, so the best five for each name stay in the first ten unless the token budget ends the reply sooner. The result says which name it was found by in `matched_alias`, and `_meta.retrieval.names` has the page that has both.
- If a page in the results has saved facts that were replaced, the reply lists them with what replaced them and since when, five at most for each page, in `_meta.retrieval.saved_facts` and in the text.
- Names are matched exactly, in any spelling of capitals. A page whose alias is the whole question comes first, and if several pages have it, all of them do. An alias inside a longer question puts no page first.
- `search_stages` in `config.json`, or `GBRAIN_SEARCH_STAGES`, set to `none` turns the search for other names off.
- `search_rerank`, or `GBRAIN_SEARCH_RERANK`, lets a reranker on a llama-server of yours read the first 25 results again. It is off unless set, and the order stays as it was if it fails or is too slow.
- Pages the caller can't read change nothing in the answer: not its results, scores, names, counts or reasons.
