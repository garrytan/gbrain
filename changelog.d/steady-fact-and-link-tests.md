**Two tests no longer fail by chance.**

### Tests

- The test of who reads a fact on a member's own page took up to 250 seconds and ran into its limit of 240. Almost all of that was one query plan that PGLite had made while the facts table was still empty. The test file now refreshes the table's statistics before each test.
- The test of a database connection that drops while links are saved sets up the drop before the edit, so the background writer can't finish the links first.
