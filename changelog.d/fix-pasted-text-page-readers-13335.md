**Text you paste into Claude Code is no longer recorded as your own words when gbrain learns from saved session pages.**

### Fixed
- Chronicle events, `propose_takes`, conversation facts and `extract_atoms` now read a saved session page without its pasted blocks. Pasted text no longer becomes a fact, event, take or atom, about you or about anyone else named in it. To keep something you pasted, save it with `gbrain remember` (#13335).
- What you typed after a long paste is now read. Before, the paste could fill the whole reading window.
- Dream `synthesize` still takes ideas from pasted text, but its prompt now says someone else wrote it, and a pasted quote presented as yours is removed from the idea page.
- Saved session pages keep the pasted text, and search still finds it.
- Facts, events, takes and atoms recorded from pasted text before this release are not removed. A page is read the new way only when it changes, or for facts when you run `gbrain extract-conversation-facts --slug <page> --force`.
