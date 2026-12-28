**What your agent looks up in GBrain now arrives whole, with the right page in it.** Claude Code and Codex show only so much of an answer, and GBrain often sent more: the agent paid for it and saw a 2 KB preview, or lost the middle. In our test with 48 questions on two made-up brains (120 and 5,000 pages), a plain `search` put the sentence with the answer in front of the agent for 31% and 25% of the questions before, and for 100% and 81% now, at about a seventh of the tokens for each answer found. Those brains have long pages and chats. A brain of mostly short pages gets larger answers than before, because more pages fit in one.

### Changed
- **`search`, `query` and `recall` fit the agent's client.** An answer holds at most 24,000 bytes, or 45,000 when the call names a size. Rows come best first, and what did not fit is named with the call that returns it. Set the size with `gbrain config set mcp.answer_bytes <n>` (`0` never cuts). ([how big an answer gets](docs/mcp/README.md#how-big-an-answer-gets))
- **When a row holds only part of its page, a line says how to read the rest.** An answer deep in a page of 24 KB or more may now take that second call.
- **As many pages as fit, not three.** A `search` or `query` without `limit` no longer stops at three pages found by meaning, which hid the page ranked fourth or fifth ([#14354](https://github.com/garrytan/gbrain/issues/14354)). `search.remote_page_cap` still sets a ceiling if you want one.
- **`get_page` with `include_content` gives an agent the text once,** in `content`, and not again in `compiled_truth` and `timeline`. A page costs about half as many tokens to read.
- **Of two saved facts that answer a question equally well, the newer one comes first,** facts show when they were saved, and a fact that a newer one may replace says so. The saved facts beside search results may now take 4,000 characters, and what is left out is named with the call that returns it.
- **Thanks or "say OK" no longer sends your agent to the brain first.** With a small model that cost three requests. Run `gbrain setup <your agent> --instructions-only` once to get the new line.

### Fixed
- With a page ceiling set, a page that holds one word of the question no longer pushes out the page ranked first ([#14686](https://github.com/garrytan/gbrain/issues/14686)).
- `explain_target` says when the page ceiling left the page out, and gives the call that returns it, instead of `target_not_recorded` ([#14687](https://github.com/garrytan/gbrain/issues/14687)).

<!-- behavior-change: answers_fit_agent_client -->
<!-- behavior-change: get_page_text_once -->
<!-- behavior-change: remote_page_cap_off_by_default -->

Contributed by @dyana1lyons-ai (#14354), @helsinglight (#14686 and the numbers in #14354), @DaCal90 (#13775, and a review that found whole chats shrinking beside many short pages) and @AmmarBasha2011 (#14693).
