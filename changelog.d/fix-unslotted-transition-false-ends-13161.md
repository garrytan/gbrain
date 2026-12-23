---
important: regression
---
**Common sentences about something else no longer hide where someone works, their job title, the city they live in, or a company's plan.**

### Fixed

- Since 0.60.809.0, a saved conversation fact could drop out of `recall`, the `entity` card and search's saved facts when a later note used a similar verb: "Alice left Monday for Porto" ended her employer, "named Employee of the Year" ended her role, "Acme moved to Google Workspace" ended the city it is based in, and "switched to free shipping" ended its plan. GBrain now recognizes these kinds of sentences (dates and trips, meals and events, awards, tools and funding stages, ordinary nouns such as "free shipping", and sentences about somebody else) and keeps the saved fact. Nothing was deleted, so the hidden facts come back on the next read with no repair step (#13161, reported by @DaCal90).
- Some rarer unrelated sentences can still hide a true fact, as before: "Alice joined Carol at the airport", "Alice took on the role of peacemaker".
- Real changes still end the old value: "joined Globex", "left Acme for Globex", "was promoted to CRO", "moved to Lisbon", "moved its headquarters to Lisbon", "downgraded to Pro".
- A few wordings now keep both dated facts, because the same words also describe something unrelated: a bare "Acme moved to Lisbon" about a company, "Acme now uses Adyen" for its general vendor, "joined Globex in Berlin", "moved to Lisbon for the summer" and "joined Zoom last year". `recall` with a question can then show the older fact first, so check the dates.
