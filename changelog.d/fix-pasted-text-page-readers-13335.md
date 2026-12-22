**Text you paste into Claude Code is no longer recorded as your own words when gbrain learns from saved session pages.**

### Fixed
- Chronicle events, `propose_takes`, conversation facts and `extract_atoms` now read a saved session page without its pasted blocks. Pasted text no longer becomes a fact, event, take or atom, about you or about anyone else named in it. To keep something you pasted, save it with `gbrain remember` (#13335).
- What you typed after a long paste is now read. Before, the paste could fill the whole reading window.
- Dream `synthesize` still takes ideas from pasted text, but its prompt now says someone else wrote it, and a pasted quote presented as yours is removed from the idea page.
- Saved session pages keep the pasted text, and search still finds it.
- Upgrading does not remove what was recorded from pasted text before. When a saved session page changes, gbrain reads it the new way and withdraws the facts, atoms and events it had recorded from that page before. To do that for one page's facts now, run `gbrain extract-conversation-facts --slug <page> --force`. Proposed takes stay until you reject them. Facts and events also stay when the page has nothing left to learn from without the paste. The guide shows how to list all of these ([Pasted content](docs/guides/ambient-writeback.md#pasted-content)).
