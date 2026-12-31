**Searches with `--since` or `--until` over months or a year read far less from the disk on a large Postgres brain.**

### Fixed
- Such a search walks the vector index and drops what lies outside the dates. Postgres loaded the vector of every dropped passage too, just to work out a distance nobody used. The dates are now checked first. On a test brain of 800,000 pages with a slow disk, the vector step of a new question over the last year went from about 1.2 seconds to 0.7, and over 30 days from 19 seconds to 10 where it has to walk. Results are the same.
