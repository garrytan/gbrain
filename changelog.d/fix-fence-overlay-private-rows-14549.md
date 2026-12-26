**Agents open pages with thousands of facts in half a second or less again, instead of 2 to 8 seconds.**

### Fixed
- When an agent without access to private facts opens a page, GBrain hides the rows of its facts table that are private. It went through all the facts of the page again for every row. It now reads the private ones once. On a made-up brain, `get_page` for a page with 2,425 facts took 2 seconds and now takes 0.2. Which rows are hidden stays the same. (#14549)
- `entity` for the same page took 7 seconds and now takes 0.5. Most of that was Postgres compiling the query that counts the facts, which its default settings do for a query that looks expensive. (#14549)
