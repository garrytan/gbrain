**Readings that come back after the upgrade stand in their old place, so the latest figure stays the latest.**

### Fixed
- **A reading that an older version left out of a page's facts table comes back where it stood.** The table says 50, 40, 50 and then 60: after the upgrade your agent still names 60 as the latest, also when the rows have no date.
- A figure with more than 50 readings is compared with all of them, so a note that repeats the latest value adds no row.
- The nightly `extract_facts` takes less than a second for a page with 800 dated readings.
- While a source is closed after a restore, a fact that two notes in another source state stays readable there. What was made from the closed source stays hidden, also when its note there is gone and another note says the same.

Contributed by @DaCal90.
