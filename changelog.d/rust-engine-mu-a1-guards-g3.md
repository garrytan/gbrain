**A remote caller on a served Rust brain no longer learns of a private page, or a page outside its sources, through sixteen more reads by slug, prefix, title or page list.**

### Fixed
- A remote caller's existence, title, alias, identity, text-mention, prefix, title-match, seed, name-variant, anchored-page and prefix-directory reads now answer only pages the caller may read, in the sources of its member claim. A private page, a private page in the trash, a page of a source outside the grant, and a call with no member claim answer as a page that does not exist.
- The two reads that stop after two slugs (`findExactBasenameCandidates`, `readLiveSlugs`) now check the slugs first, so a private page never takes one of their two places. They take at most 64 slugs of at most 4096 bytes each.
- The prefix directory read takes the caller's page policy as an argument, so a directory that holds only private pages is not named, and a directory of readable pages is still found.
- The prefix candidate, prefix title-match, seed title, anchored-page, page title and page date reads now apply the caller's page policy inside the read, before they rank and limit, so a private page takes none of the places of a limited read. A prefix candidate's `connection_count` counts a link only when its other page is live, readable and in a source the caller may read. An entity the caller may not read answers as a missing entity.
- A remote belief history read skips events the caller may not read inside the read: no row, id or stub of one is sent, and a page the caller may not read answers as a missing page. The caller's own paging is kept by one trailing marker that carries only the last raw id scanned.

### Changed
- On a brain whose operator lets remote callers read private pages, the prefix directory read and the six reads above keep the caller's own page policy, so they can answer less than `get_page` does (a private page's title answers null). Only ever less, never more.
- Belief history still shows the gaps between the ids of the readable rows, the id in the trailing marker, and the time the read takes.
- Remote belief history shows take events held by `world` only, even for a caller whose takes allow-list is wider.
