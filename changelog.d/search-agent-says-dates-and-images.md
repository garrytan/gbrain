**Search does what the call says and no longer guesses dates or pictures from the wording.**

### Changed
- A date in the question no longer changes the results. Pass `since` and `until` instead; both are now listed for `search` as well as `query` on the starter and core tool lists. "Between May and August 2023" used to lift only the pages from August, because a month without its own year was skipped.
- Search looks for pictures only with `cross_modal: "image"` or `"both"` (`--cross-modal`). Words like "photo", "slide" or "look like" no longer send a text question to image search. `auto` is still accepted and means text.
- An image search on a brain with no multimodal model or no embedded images now searches the text and reports `image_search_unavailable`, instead of skipping the keyword search.
- **Worse without the arguments,** before and after on a made-up brain of 523 pages:
  - Questions that name a month and pass no dates find 33 of 58 matching pages instead of 54; questions about several months 144 of 249 instead of 170. Without an embedding key it is 13 instead of 39, and 55 instead of 109.
  - Requests for a photo without `cross_modal` find the picture in 0 of 9 cases instead of 5.
  - `recall` finds 45 of 88 pages for questions about a period instead of 73, and saved questions 53 of 98 instead of 82. For a period, use `query` or `search` with `since` and `until` rather than `recall`.
  - If you switched on the optional `recall_needed` lookup, it finds a page for 17 of 38 messages about a period instead of 32.
  - With the arguments, results are as good as before. Your agent sees both in the tool list, and the command line prints a hint.

### Fixed
- Image search keeps the order of the picture comparison. The text reranker used to sort pictures by their file names.

### Removed
- `search.cross_modal.llm_intent`, which asked a model whether a question was about pictures. A brain that still has it set keeps working: gbrain says once that it is ignored, and `gbrain config set` on it writes nothing and succeeds.

<!-- behavior-change: search_no_date_or_image_guess -->
