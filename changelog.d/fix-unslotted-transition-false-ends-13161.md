---
important: regression
---
**A later sentence about something else no longer hides where someone works, their job title, the city they live in, or a company's plan.**

### Fixed

- Since 0.60.809.0, a saved conversation fact could drop out of `recall`, the `entity` card and search's saved facts when a later note used a similar verb: "Alice left Monday for Porto" ended her employer, "named Employee of the Year" ended her role, "Acme moved to Google Workspace" ended the city it is based in, and "switched to free shipping" ended its plan. A later note now ends a saved value only when its own words state a change of that same attribute and it is about that person or company. Nothing was deleted, so the hidden facts come back on the next read with no repair step (#13161, reported by @DaCal90).
- Real changes still end the old value: "joined Globex", "left Acme for Globex", "was promoted to CRO", "moved to Lisbon", "moved its headquarters to Lisbon", "downgraded to Pro".
- A bare "Acme moved to Lisbon" about a company, when the slot tagger did not mark it as a location, now keeps both dated facts instead of ending the old city, because the same words also describe a move to a tool or a funding stage.
