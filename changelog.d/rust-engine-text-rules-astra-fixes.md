**A Rust brain now prints numbers in its facts warnings and vector-search refusals the way JavaScript does and refuses a vector-search offset the way PGLite and Postgres do.**

### Fixed
- Print every number in a Rust brain's facts warnings and vector-search refusals with one formatter that matches JavaScript, so a huge row number in a facts warning and a query value past float4 read the same as on PGLite and Postgres.
- Refuse a vector-search offset the SQL statements cannot hold, with the same message, instead of returning an empty page. A source-scoped search whose offset plus candidate window is above 42,949,672 or below -42,949,672 is refused by name (unless `vectorLegacyGuard` is set or the column has no HNSW index), because PGLite and Postgres answer it differently, or refuse with different text, depending on the scope's share of the brain. A fractional offset whose whole part is past the int4 range now gets Postgres's `out of range` text.
