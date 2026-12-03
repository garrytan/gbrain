**Temporal history retrieval now closes inline self-corrections and routes historical employer, leadership, and scoped queries to dated facts.**

### Fixed
- Verbatim self-corrections like `Scratch Acme Example, that was my mistake;` now trigger the slot change cue so prior stints close cleanly instead of remaining open alongside the replacement value.
- Point-in-time employer questions such as `Where did Alice Example work in 2024?`, epistemic leadership queries such as `Who did I think led Project Quartz?`, and historical `Who ran ...` queries now route into dated slot history without falling out under distractor facts.
- Leadership queries using `in charge of` now narrow to explicit department scopes when named while preserving companywide history across date and relative-duration phrases, and unslotted dated fact cues avoid false matches on passive venue `being held` phrasing, vendor supply subjects, and hyphenated `-led` compound adjectives.
