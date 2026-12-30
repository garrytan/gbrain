**Your agent can read the same part of many notes in one call, so a summary over months of chats costs less.**

### Added
- `get_page` takes a list of pages, or a common beginning such as `chats/2026-*`, with the same `grep` or `section` as for one page. A summary over 179 chats used to take 125 calls, one per page, and half of what came back was the wrapping around the text. One call now returns the matching text of every page, says which pages it covers and which had no match, and names the call for the rest. On the command line: `gbrain get 'chats/2026-*' --grep "decided"`. Reading one page works as before.
- `grep` on `get_page` is in the small tool lists, so an agent finds it without asking for more tools.

### Fixed
- The guide to refused writes says when a copied PGLite brain folder still needs `gbrain sources set-path` once: in a new container, or on a computer without a machine ID.

<!-- behavior-change: get_page_many_pages_gbra2403 -->
