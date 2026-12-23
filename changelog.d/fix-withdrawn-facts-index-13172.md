**Brains with thousands of withdrawn facts get their saved facts back at the start of each turn, and `gbrain forget` works on large sources for a fact saved without an entity.**

### Fixed
- Every fact read checks each fact against the withdrawn ones. That check now looks a fact up by its fingerprint through a new index instead of walking all the withdrawn facts of the source, so the prompt hook's read finishes inside its time limit (#13172).
- Forgetting a fact saved without an entity searched the text of every page in the source, and failed once that took longer than 5 to 10 seconds. On a source with more than 20,000 chunks it now reads only the text that can hold the fact, through a new index, and forgets the same pages' copies as before. A second new index finds the pages with a facts fence (#13271).
- When that search still runs out of time, the error says so, says the fact is still active, and gives a way that works (save the same text on a private page with `gbrain remember --replaces`, then forget the new fact). The old page keeps the text crossed out until the old fact can be forgotten too. It used to suggest repairing fact fences, which had nothing to do with it.
- The next upgrade builds the three indexes on Postgres while pages and facts can still be saved, and inline on PGLite. No stored fact changes.
