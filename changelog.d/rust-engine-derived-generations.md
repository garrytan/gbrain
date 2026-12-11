**A generation publish, a managed generation activation and a ledger scrub now run to the end on a Rust brain.**

### Changed
- The rest of the generation ledger (the attempt counter, the repeat check, the retirement valve, the held rows of one input, the managed activation record, its pending and orphan lists, the source incarnations and the two purge scrubs) is now engine calls instead of raw SQL. Postgres and PGLite send the same statements as before.
- A Rust brain keeps those records itself, so a generation publish, a managed refresh activation and a purge scrub answer there as they do on PGLite and Postgres. Before, each stopped at its first raw statement on a Rust brain.
- A fence publish takes its generation key lock through the engine too. The fence's own `no_proof` recheck of the page still reads raw SQL, so a held `no_proof` result still stops on a Rust brain.
