**GBrain no longer puts a page in front of your agent when a last name is the only thing that matches.**

<!-- behavior-change: surname_push_off_gst7076 -->

### Changed
- "Did Galewright follow up?" used to push the page of the one Galewright in your brain into the conversation. A last name alone says too little about whom you mean, so that page is no longer pushed: not in Claude Code, Codex, OpenCode or OpenClaw, and not by `gbrain watch` or `volunteer_context` at their default settings. It no longer takes a place from a better match either.
- The page still comes up when the conversation gives the full name or an alias. If you usually call someone by last name, add it to the page's `aliases`.
- Looking someone up by last name works as before, for example with `gbrain entity Galewright`. `volunteer_context` and `gbrain watch` still return last-name matches when you pass a lower `min_confidence`, such as 0.5.
- To get the old behavior back, set `"retrieval_reflex_surname_push": true` in `~/.gbrain/config.json`, or export `GBRAIN_RETRIEVAL_REFLEX_SURNAME_PUSH=1`.
