**Search does what the call says and no longer guesses dates or pictures from the wording.**

### Changed
- A date in the question no longer changes the results. Pass `since` and `until` instead; both are now listed for `search` as well as `query` on the starter and core tool lists. "Between May and August 2023" used to lift only the pages from August, because a month without its own year was skipped.
- Search looks for pictures only with `cross_modal: "image"` or `"both"` (`--cross-modal`). Words like "photo", "slide" or "look like" no longer send a text question to image search. `auto` is still accepted and means text.
- An image search on a brain with no multimodal model or no embedded images now searches the text and reports `image_search_unavailable`, instead of skipping the keyword search.
- **Worse without the arguments:** a question that names a period and passes no dates finds fewer pages from that period, also in saved questions and in the pages `recall` returns, and a request for a photo without `cross_modal` finds text pages only. Your agent sees both arguments in the tool list. For a period, use `query` or `search` with `since` and `until` rather than `recall`.

### Fixed
- Image search keeps the order of the picture comparison. The text reranker used to sort pictures by their file names.

### Removed
- `search.cross_modal.llm_intent`, which asked a model whether a question was about pictures. A brain that still has it set keeps working: gbrain says once that it is ignored, and `gbrain config set` on it writes nothing and succeeds.

<!-- behavior-change: search_no_date_or_image_guess -->
