**An agent's first help from GBrain comes in about a second with many sources too, and big fact lists are searched faster.**

### Fixed
- `context_pack` and `entity` look a name up in all your sources with one read each, not source by source. With 13 sources and a remote database, looking up two names went from about 1.6 seconds to 0.7 on a brain of 800,000 pages, and two short names from 4.9 to 1.8. The answers are the same (#14919).
- `gbrain call` reads the settings once per question, as the server already did, and not again for every name.
- A session start with your private notes no longer reads its notes twice in a row on Postgres: the check that decides whether the session stays private runs beside them.
- On a large Postgres brain, a session start or a card that finds a page no longer spends two to three seconds while Postgres compiles the query for that one page. Before, the session start could run out of time and leave the cards out.
- `recall` with a question, and the saved facts beside a search, read the text of each matching fact once instead of up to five times. With 75,000 facts, a question made of common words took about 2 seconds instead of 3.5 to 4. No migration is needed (#12304).

### Added
- `context_pack` takes `source_ids`, as `recall` and `search` do: names are looked up in those sources only.

Contributed by @warren-commits and @DaCal90.
