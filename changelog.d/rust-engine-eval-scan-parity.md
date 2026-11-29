**The memory-trust evals' text scan on the Rust engine now finds the same numbers and columns as on PGLite and Postgres.**

### Fixed
- On the Rust engine the text scan now gives a long number stored as a whole jsonb value with every digit as Postgres prints it. It reads the digits the record stores, so a 17-digit number such as `100000000000000.12` is no longer printed with a different last digit, and a search for the stored number finds it.
- On the Rust engine the text scan now reads a derived generation's completeness, held context and proposal as jsonb columns, a whole number included, as the SQL engines do.
- On the Rust engine a derived generation now keeps its completeness as written, so the text scan gives it with every digit, the scale of a number (`8675309.00`) and Postgres's key order, and still does after a fact purge drops its fence. A generation written before this upgrade keeps the old reading until it is written again.
- On the Rust engine the text scan no longer reads the dates of a link transition or a link relationship, which the SQL engines keep in date columns and do not scan, so a date no longer gives an extra hit.
- On the Rust engine `get_backlinks` from a remote caller now answers for a page the caller cannot read exactly as it answers for a page that does not exist. The target lookup now applies the caller's private-page filter through the engine method on every engine, so the Rust engine serves it too, instead of refusing it as a raw SQL read.
- On the Rust engine the grouped page counts (`get_stats` with `by` or `since`) from a remote caller now leave out the pages the caller cannot read, as on PGLite and Postgres, instead of refusing the read. `get_backlinks` uses these counts to name the visible page types, so it now answers on Rust too.
