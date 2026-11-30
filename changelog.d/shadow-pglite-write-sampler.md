**A PGLite brain with an engine shadow now checks its writes against the Rust engine, so the swap check's write criterion can pass on PGLite brains.**

<!-- behavior-change: shadow_pglite_write_sampler -->

### Fixed
- The engine shadow built its write checker only on Postgres, so a PGLite brain never compared a write and swap criterion 5 could never pass on it. PGLite brains now sample writes at the shadow's write sample rate, and the status and swap check no longer say PGLite brains record no write comparisons. Postgres write sampling stays off, as before.
- PGLite cannot stop a running statement, so the read before a checked save checks its 2-second deadline between statements (`preimage_timeout`, never counted toward the write criterion) and refuses a copy with more than 256 KB of row text, counted in UTF-8 bytes by the database before the rows are fetched and again after (`preimage_too_large`). The save itself always goes through.
- Saves end in the same order as with the shadow off: only a checked save's own statements wait for the read before it. A statement another caller sends meanwhile goes first, and that save is not compared (`hold_overtaken`), so a caller that does not await its writes loses coverage but never gets a false pass. The swap report shows the count.

### Cost
- Measured on a small local PGLite brain at write sample rate 1 against rate 0 (200 saves per run, 8 interleaved runs): a page save takes 8.51 ms instead of 2.10 ms at the median (p95 12.14 ms instead of 2.63 ms), a link save 6.78 ms instead of 0.90 ms (p95 8.84 ms instead of 1.29 ms), and a read sent right behind a checked save 1.26 ms instead of 0.63 ms. At the default write sample rate of 0.05 that is about 0.3 ms more per page save on average. The read before a save at its limits (195 links, 40 pages) took 19.9 ms at the median; its slowest single statement took 4.5 ms. Lower `write_sample_rate` or stop the shadow to remove it.
- Known limits: one long synchronous PGLite statement still runs to its end past the 2-second deadline; the read after a save is checked for size only after it is fetched (`sample_too_large`); a save made while another caller's statements are in flight is not compared (`hold_overtaken`).
