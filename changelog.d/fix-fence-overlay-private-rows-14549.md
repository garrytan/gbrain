**Agents read pages with thousands of facts in well under a second again, instead of many seconds.**

### Fixed
- When an agent without access to private facts opens a page, GBrain hides the rows of its facts table that are private. It went through all the facts of the page again for every row. It now reads the private ones once. On a made-up brain that step took 19 seconds for a page with 11,349 facts and now takes 0.2 seconds; with 2,425 facts it was 1 second and is now 0.04. Which rows are hidden stays the same. (#14549)
