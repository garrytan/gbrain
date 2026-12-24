**Add the opt-in `gbrain-search` crate: keyword and vector indexes for the native Rust engine whose edits and purges cost the same however large the brain is.**

### Added

- Add `gbrain-search` under `rust-next/stage1-integrated/`, still excluded from the default workspace. An edit writes about its own page. A purge writes again only the files of up to 16 MB that hold the page, and returns once no index file in use holds a word or a vector of it.
- Vector search needs no training step and no rebuild, and several embedding columns, facts and takes each have their own index, of any number of dimensions. A search looks at every vector the caller may read, so it takes longer the more of them there are.
- Keyword search finds a word with an accent however it was typed: as one character, or as a letter with the mark after it.
- What a caller finds depends on the pages it may read and nothing else: pages hidden from it change no hit, order or score. How long a search takes can still depend on them.
- A search says when its answer may be incomplete: the index hasn't been compared with the store since it was opened, or a file turned out to be damaged.
- A keyword file too damaged to be written again is dropped whole, so it never holds up a purge or a flush. `version` then says which pages are missing.
- A put without a version, or with two items under one number, is refused.
- Every search through `Indexes` names the pages the caller may read, so an access rule that couldn't be read can't turn into "every page".
- Only one process can have the indexes open. Opening removes only its own files, and stops before removing anything if the directory holds something else under an index's name.
- Only the first 128 different words of a keyword query count, and asking for more hits than there are takes no extra memory.
- Add the five embedding states (`EMB_READY` to `EMB_PENDING`) to `gbrain-contract`.
