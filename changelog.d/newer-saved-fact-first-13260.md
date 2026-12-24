**When a job, city or plan changes and both facts are saved, recall now answers with the newer one first.**

### Fixed

- `recall` with a question, and search's saved facts, put the newer of two facts about the same thing first: "Alice is at Globex these days" now comes ahead of the older "Alice works at Acme". Before, the older fact usually came first, and a caller asking for one result got only that one. This also works when the question leaves out the name ("Where does she work?" with `entity` set). Questions about the past, or about the older value by name, keep their order. Nothing to configure (#13260).
- `gbrain recall` prints each fact's date, so two answers can be told apart.
- More real changes end the old value when the sentence goes on: "relocated to Lisbon for a new role", "moved its headquarters to Lisbon last quarter", "switched to the Pro plan this morning", "joined the Platform team working on search", "joined Globex as a financial advisor", "now reports to the office manager" (#13161, reported by @DaCal90).
- Some changes still leave both facts in place, now newest first: "Alice moved to Lisbon for a new role", "Acme moved to Lisbon", "joined Globex in Berlin". A few wordings are still not recognized as an answer to the same question, such as "Alice joined Dr. Pepper", so check the dates.
