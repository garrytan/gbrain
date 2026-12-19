**Doctor `link_resolution_opportunity` now says when it read only a sample, also when slugs repeat across sources.**

### Fixed
- The check scans the 1,000 newest live pages in scope but decided whether that was everything by the size of its slug index, which holds distinct slugs and includes soft-deleted pages. With a slug shared across sources, 1,001 live pages over 1,000 slugs read as complete: the oldest page was skipped with no sample note and no `exact: false`. With soft-deleted pages, a complete read claimed a sample of a larger total. It now counts the live pages in scope in the same statement as the sample, so the note and `total_pages` give the real total (#12089).
