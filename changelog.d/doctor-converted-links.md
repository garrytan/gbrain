---
---
**`gbrain doctor` finds links that an older `gbrain jobs submit unify-types` made from pages that not everyone may read.**

### Added
- The check `unify_types_restricted_links` counts saved links that say the same as a restricted relationship page, also when only the page's Markdown file is left. It changes nothing. `gbrain doctor --only unify_types_restricted_links --json` lists each link, on the brain host only. Keep the ones you added on purpose; the guide says how to remove the others.
