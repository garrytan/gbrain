**Three search settings that did not make search clearly better are going away on or after 19 January 2027.**

`search.alias_token_hop`, `search.keyword_phrase` and `search.title_qualified` are off by default. In a retest in December 2026 none of them passed the marks set beforehand, so they will be removed. Nothing changes until then.

### For contributors
- `src/core/retired-feature-warnings.ts` names any of the three that a brain has switched on, in the upgrade notice, on the command line, over MCP and in `gbrain doctor --only behavior_changes`.
- `deprecations.d/search_alias_token_hop.md`, `search_keyword_phrase.md` and `search_title_qualified.md` hold the removal date.

<!-- behavior-change: search_options_ending -->
