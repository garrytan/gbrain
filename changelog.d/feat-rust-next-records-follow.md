**Let the opt-in Rust record store follow Git, the system of record.**

### Added

- Add `follow` to `gbrain-records`: one call takes the files that a commit changed, updates their pages, links, takes and facts in one transaction, and notes the commit with them. Saves that Git doesn't have yet stay readable, and a commit that comes late doesn't undo them. A file changed outside GBrain counts, and the text it replaces is kept as a version. Nothing calls it yet: PostgreSQL and PGLite stay GBrain's engines.
- A commit never opens a private page, deletes one because it has no file, or brings back what was purged or withdrawn.
- Build a store anew from the files, also after a crash in between, without doing saves again that are in Git already.
