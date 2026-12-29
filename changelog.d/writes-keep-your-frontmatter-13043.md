**The head of your notes stays as you wrote it when GBrain adds a fact, a timeline entry, a take or a paragraph.**

### Fixed
- Every such write used to print the whole frontmatter again from the database: comments were gone, the postcode `02134` became `2134`, version `1.10` became `1.1`, `2026-01-01` became a timestamp in quotes, and the keys changed places. Now GBrain changes only the lines of the keys it really changes and leaves every other line of the frontmatter alone. A tag you add rewrites the `tags` lines and nothing else (#13043).
- When the frontmatter can't be edited one key at a time (a YAML anchor used in two places, for example), or a comment in it holds what looks like a password or key, it is printed whole, as before.

Contributed by @DaCal90.
