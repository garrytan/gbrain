**Six search settings that did not make search clearly better are gone, and search does less work to get the same answers.**

`search.alias_token_hop`, `search.keyword_phrase`, `search.title_qualified`, `search.supersession_promote`, `search.entity_anchoring` and `search.qualified_aliases` were off by default and were announced in December 2026. If you had one switched on, gbrain says it is gone and how to clear it. Search still ranks a replaced page lower and names the page that replaced it.

### For contributors
- The search cache key loses its `sp=` part, so each cached answer is looked up afresh once after the upgrade.
- `removedSettingLine` in `src/core/retired-feature-warnings.ts` answers `gbrain config set` for a setting that is gone.
- `resolveSupersessionGraph` only finds which page replaced a result; keyword search still follows up to eight replacements.

<!-- behavior-change: search_alias_token_hop_removed -->
<!-- behavior-change: search_keyword_phrase_removed -->
<!-- behavior-change: search_title_qualified_removed -->
<!-- behavior-change: search_supersession_promote_removed -->
<!-- behavior-change: search_entity_anchoring_removed -->
<!-- behavior-change: search_qualified_aliases_removed -->
