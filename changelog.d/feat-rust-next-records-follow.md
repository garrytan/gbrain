**Let the opt-in Rust record store follow Git, the system of record.**

### Added

- Add `follow` to `gbrain-records`: one call takes the files that a commit changed, updates their pages, links, takes and facts in one transaction, and notes the commit with them. Saves that Git doesn't have yet stay readable, and a commit that comes late doesn't undo them. A file changed outside GBrain counts, and the text it replaces is kept as a version. Nothing calls it yet: PostgreSQL and PGLite stay GBrain's engines.
- A commit never opens a private page, deletes one because it has no file, or brings back what was purged or withdrawn.
- Build a store anew from the files, also after a crash in between, without doing saves again that are in Git already.
- Add private sources (`private_to`): everything in one is for one person, without marking each page. A separate call takes the setting off, and the store says beforehand how many pages that opens; a source nobody has set up is closed.

### Changed

- A purge no longer overwrites free space in the store's file and its log. The page is gone for every reader at once and doesn't come back, as before, and the answer now names where its text can still be: Git's history, older copies and free space.

### Removed

- Take the store's own backup and restore out again, with its list of purges. The store is built from Git and what the host keeps, so a second full copy of it isn't needed. What was purged stays away from a new store by the keyed hashes the host keeps.
- Take the calls that load another database's rows out again. A brain that comes from another database is built from Git, and only gets the hashes of what was purged or withdrawn there.
