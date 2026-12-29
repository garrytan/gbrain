---
important: data-loss
---
**Saying that someone left and came back keeps both periods of the link; the second no longer replaces the first.**

<!-- behavior-change: link_periods_stay_apart -->

### Fixed
- On a brain with managed writes, `add_link` put every date it got into the one row of a page's `## Links` table. A second period (Alice worked at Acme 2020 to 2022, then again from 2024) replaced the first one in the page, its file and the dated reads, or was refused with "does not parse cleanly" although the table was fine. The second period now gets a row of its own (`manual-2`, then `manual-3`), and the reply names it. Dates that fit the stored period still correct it, and a `valid_until` alone ends the last period that started by then.
- A second day of an event, such as another `invested_in`, is kept beside the first one in the same way, as a brain without managed writes already did. (#13059)
