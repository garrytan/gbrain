**Routing checks no longer say a skill is missing when they cannot find its triggers.**

### Fixed
- `gbrain routing-eval` and Doctor explain when a skill is absent from the structural trigger index. A child guide under `references/` can help the catalog suggest its parent skill, but it does not register a routing table entry. Scores and skill suggestions are unchanged.
