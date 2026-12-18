**`entity` and `context_pack` find a renamed page by its old slug, as `get` does.**

### Fixed
- A renamed page keeps its old slug as an alias, but the entity card lookup read names, titles and current slugs only: `entity` with the old slug answered `found: false` and `context_pack` returned no card for `entity_refs` naming it. An exact slug that names no live page now follows its alias in the same source; a live page at the slug still wins, and a remote caller still cannot reach a private renamed page.
