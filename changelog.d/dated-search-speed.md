**Searches with `--since` or `--until` on a large Postgres brain are fast again, and no longer come back incomplete.**

### Fixed
- On a brain of several hundred thousand pages, a search for the last month took longer than one over all dates and often ran out of time, so it answered without its best matches by meaning. The dated pages are now found first and only their text is compared, on several processes. In a test brain of 800,000 pages, the first search of the last 30 days after a restart went from 11 to 13 seconds down to about 3, and later ones from 1.7 seconds to 0.7. Results and their order are the same wherever the old search finished.
- The word part of such a search starts from the dated pages whenever they are fewer than the pages that hold the words. Until now that stopped at 10,000 pages.
