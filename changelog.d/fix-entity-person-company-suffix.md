**Regex entity extraction no longer files people as companies when a name merely ends in a company suffix (Marco, Federico, Kai).**

### Fixed
- `extract_entities` and the enrichment stubs typed a name as a company when any word ended in "co", "ai", "lab" and so on (case-insensitive, no word start), so `Marco Example` became `companies/marco-example`. The suffix must now be a whole word of the name (`Widget Co`, `Acme Labs`).
