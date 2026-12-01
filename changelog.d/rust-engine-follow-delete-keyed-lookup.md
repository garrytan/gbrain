**The Rust shadow follower deletes a page and settles a key clash by reading only the records that matter, so one delete on a brain with a million entries drops from about four seconds to a few milliseconds.**

### Fixed
- When the shadow follower deleted a page, it read every chunk, tag and link entry in the brain to find the ones that named the page. A unique-key clash read the whole relation the same way. On a brain with a million entries one delete read a million records and took about four seconds, and a clash read two million and took about ten. The follower now keeps two small indexes beside its digest entries, one by parent value and one by unique key, and reads only the entries they name. With a million entries the same delete reads 25 records in about 5 milliseconds, and a clash reads 28.
- A page with many links of its own keeps only the sort key of each link while its delete is going on, and deleting many takes of one page looks up that page's evidence once instead of once per take.

### Changed
- The store format is now 21 (the one before it is 7). A new brain gets the indexes as it is seeded. An older brain with no entries gets them when it opens. An older brain that already holds entries keeps reading by full scan, which gives the same answer, until it is seeded again; there is no backfill yet. Formats 8 to 20 are left unused on purpose: other branches hold them, and the number can move at intake. The access-token holder lookup still reads by scan.
