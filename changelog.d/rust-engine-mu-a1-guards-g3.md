**A remote caller on a served Rust brain no longer learns of a private page, or a page outside its sources, through sixteen more reads by slug, prefix, title or page list.**

### Fixed
- A remote caller's existence, title, alias, identity, text-mention, prefix, title-match, seed, name-variant, anchored-page and prefix-directory reads now answer only pages the caller may read, in the sources of its member claim. A private page, a private page in the trash, a page of a source outside the grant, and a call with no member claim answer as a page that does not exist.
- The two reads that stop after two slugs (`findExactBasenameCandidates`, `readLiveSlugs`) now check the slugs first, so a private page never takes one of their two places. They take at most 64 slugs of at most 4096 bytes each.
- The prefix directory read takes the caller's page policy as an argument, so a directory that holds only private pages is not named, and a directory of readable pages is still found.
- A remote belief history read sends a row the caller may not read as its id alone, so the caller's own paging still sees every row it scanned.

### Changed
- On a brain whose operator lets remote callers read private pages, the prefix directory read keeps the caller's own page policy, so it can answer less than `get_page` does. A read that is limited by its rows and filtered by its output (the prefix, title-match, seed and anchored-page reads) can answer fewer rows than its limit. Both only ever show less, never more.
- Remote belief history shows take events held by `world` only, even for a caller whose takes allow-list is wider.
