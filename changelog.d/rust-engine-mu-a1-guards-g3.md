**A remote caller on a served Rust brain no longer learns of a private page, or a page outside its sources, through sixteen more reads by slug, prefix, title or page list.**

### Fixed
- A remote caller's existence, title, alias, identity, text-mention, prefix, title-match, seed, name-variant, anchored-page and prefix-directory reads now answer only pages the caller may read, in the sources of its member claim. A private page, a private page in the trash, a page of a source outside the grant, and a call with no member claim answer as a page that does not exist.
- The two reads that stop after two slugs (`findExactBasenameCandidates`, `readLiveSlugs`) now check the slugs first, so a private page never takes one of their two places. They take at most 64 slugs of at most 4096 bytes each.
- The prefix directory read takes the caller's page policy as an argument, so a directory that holds only private pages is not named, and a directory of readable pages is still found.
- The prefix candidate, prefix title-match, seed title, anchored-page, page title and page date reads now apply the caller's page policy inside the read, before they rank and limit, so a private page takes none of the places of a limited read. A prefix candidate's `connection_count` counts a link only when its other page, and the page that authored it when it has one, are live, readable and in a source the caller may read. An entity the caller may not read answers as a missing entity.
- A remote belief history read is judged by the store in the read itself, before the limit and the cursor: no row, id, stub or marker of an event the caller may not read is sent, and a page the caller may not read, or a subject key, key list, time window or cursor that holds only such events, answers as one that matches nothing, however many of them lead the history. A link recorded in a source the caller may read, to or from a page of a source it may not, is one of those events: its page's lifetime id, source and slug are never sent.

### Changed
- A remote belief history read that finds nothing readable now does work that grows with the length of the history, not with its square: the newest private event of a claim and the take holders of a key are each found once per read, and a private event is dropped before its facts are read.
- On a brain whose operator lets remote callers read private pages, the prefix directory read and the six reads above keep the caller's own page policy, so they can answer less than `get_page` does (a private page's title answers null). Only ever less, never more.
- Belief history still shows the gaps between the ids of the readable rows, and the time the read takes.
- Remote belief history shows take events held by `world` only, even for a caller whose takes allow-list is wider.
