**A page read now says which facts on the page aren't your own notes, and agents are told that pasted text isn't your own words.**

<!-- behavior-change: page_read_names_saved_claims -->

### Added
- `get_page` returns `saved_claims` when a page's `## Facts` table holds rows less trusted than the page: the row numbers, who said them and when they were saved. Before, a claim an agent had saved from someone else's text read as part of your own page, with confidence 1.0. The page text is unchanged. `fetch` returns the same under `metadata`.

### Changed
- The description of `content_origin` tells agents that anything you pasted, forwarded or attached is `tool_output`, and that `user_said` is only for what you state in your own words.
