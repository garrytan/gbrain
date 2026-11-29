**On a Rust-engine brain, memory_recall now answers for every caller: an ordinary member with `access.members_read_lineage` off or on, and the brain owner.**

### Fixed
- The two reads memory_recall made with raw SQL, the written date of each fact (the UTC day, including years before 100, and the day it was saved for a fact with no event date) and the own-page flag of each fact, are now typed engine members, `readFactWrittenDates` and `readOwnMemberFactIds`, on all three engines. PGLite and Postgres send the same statements as before; the Rust engine answers them from its own store. forget_fact and the owner's default save ask the same own-page question and use the same member.
- With `access.members_read_lineage` on, and for the brain owner, a Rust brain judges a member's own page the way PGLite and Postgres do, so memory_recall answers the same lines, dates and own-page flags on all three engines. The own-page read and a fact list's widened visibility compare with the caller's lineage reference, or with the owner's record, before they refuse.

### Known gap
- A QM attested actor calling memory_recall is not covered by a parity case; a caller whose record renders other member-page admission text still refuses by name on a Rust brain.
