**Apple Contacts enrichment lists a card's linked people in the same order on every server.**

### Fixed
- The read that lists each contact card's linked person pages sorted their source and page names in the database server's collation. On a Postgres server with a non-C locale, enrichment could take a different person page first than the Rust engine and PGLite do. The sort now uses byte order, like every other source sort.
