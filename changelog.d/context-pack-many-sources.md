**An agent's first help from GBrain comes in about a second with many sources too, and big fact lists are searched faster.**

### Fixed
- `context_pack` and `entity` look a name up in all your sources with one read each, not source by source. With 13 sources and a remote database, looking up two names went from about 3.5 seconds to under one. The answers are the same (#14919).
- `gbrain call` reads the settings once per question, as the server already did, and not again for every name.
- A session start with your private notes no longer reads its notes twice in a row on Postgres: the check that decides whether the session stays private runs beside them.
- `recall` with a question, and the saved facts beside a search, read the text of each matching fact once instead of up to five times. On a brain with tens of thousands of facts a question with common words is answered in about a third of the time. No migration is needed (#12304).

### Added
- `context_pack` takes `source_ids`, as `recall` and `search` do: names are looked up in those sources only.

Contributed by @warren-commits and @DaCal90.
