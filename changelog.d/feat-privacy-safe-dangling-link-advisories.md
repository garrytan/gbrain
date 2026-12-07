**Page writes now return non-blocking, privacy-safe advisories when internal markdown or wikilink targets are missing or inaccessible.**

### Added
- Committed page writes (`put_page`, `edit_page`, `append_page`, `capture`, `restore_page`, and `revert_version`) and authorized `get_write_request` polls now attach a bounded `dangling_links` advisory when internal `[text](path)` or `[[wikilink]]` targets are unavailable to the caller.
- Findings cap at 5 shown targets with `truncated_count`, scan at most 50 unique targets per save, and include a one-hop read-only `find_pages` fix without ever blocking or rolling back a save.
- MCP sessions deduplicate standing dangling-link warnings per caller identity, session, source, and slug so follow-up edits only surface newly introduced broken links.

### Security
- Missing, private, quarantined, below-`minTrust`, rederive-hidden, and out-of-scope targets all emit the identical `target_unavailable` shape so restricted callers cannot probe hidden pages.
- Advisories are computed live against the committed revision and caller read policy and are never stored in `persistence_requests.outcome`.
