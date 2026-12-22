**Brains with thousands of withdrawn facts get their saved facts back at the start of each turn.**

### Fixed
- Every fact read checks each fact against the withdrawn ones. That check now looks a fact up by its fingerprint through a new index instead of walking all the withdrawn facts of the source, so the prompt hook's read finishes inside its time limit (#13172).
- The next upgrade builds the index on Postgres while facts can still be saved and forgotten, and inline on PGLite. No stored fact changes, and every read returns the same facts as before.
