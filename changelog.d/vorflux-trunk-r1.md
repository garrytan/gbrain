**The optional Rust store engine catches up with its core: it opens brains in data format 20 and fixes write and purge checks found in review. The Rust engine stays off by default.**

### Fixed
- The Rust store now opens a brain that a newer Rust build already moved to data format 20. Older Rust builds refuse such a brain with a typed "format unknown" stop and change nothing.
- While a brain moves between engines, the Rust store refuses writes from the side that does not own the brain, so a swap cannot lose a write.
- Rust store writes now refuse a retained page version whose body does not match its storage form, and a secret record that names a page that does not exist, as Postgres does.
- Rust page reads find a page stored under an older decomposed spelling when a composed twin also exists, and a retrieval weight that is not a number clamps to 1 as in Postgres.
