**GBrain no longer merges duplicate pages by itself. The nightly run lists them for you.**

<!-- behavior-change: nightly_lists_duplicate_pages_13156 -->

### Fixed
- The nightly run no longer moves facts and links from a top-level page into the page its name resembles, and no longer deletes that page and its file. A name such as `Wei 李伟` was cut down to `wei` and merged into the page of another Wei, and notes, takes and links the merge did not know about were lost with the deleted page. (#13156)

### Changed
- The `extract_facts` phase lists each likely duplicate with both page names and the reason. Add `merged_into:` to the duplicate to point it at the page you keep, or `distinct_from:` if the two differ, and the pair leaves the list. See [the guide](docs/guides/duplicate-people.md#the-nightly-list).
