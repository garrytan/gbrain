**Three more search settings are going away on or after 19 January 2027, because normal search now finds what they added.**

`search.supersession_promote`, `search.entity_anchoring` and `search.qualified_aliases` are off by default. In a retest in December 2026 they brought 5, 2 and 0 more right pages into the first five results, on 252 questions written for each. Nothing changes until then.

### For contributors
- `src/core/retired-feature-warnings.ts` names any of the three that a brain has switched on, in the upgrade notice, on the command line, over MCP and in `gbrain doctor --only behavior_changes`.
- `deprecations.d/search_supersession_promote.md`, `search_entity_anchoring.md` and `search_qualified_aliases.md` hold the removal date.

<!-- behavior-change: more_search_options_ending -->
