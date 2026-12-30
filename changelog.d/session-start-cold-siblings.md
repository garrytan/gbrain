**The first help after a quiet spell comes faster on large brains.**

### Fixed
- For every card, GBrain looks for other pages about the same person or company. On Postgres it now finds them through the title index and no longer reads every person and company of the source from disk. With 17,000 of them that is 9 MB instead of 131 MB for each name; right after a database restart a session start with four names took 1.1 to 1.2 seconds instead of 1.6 to 1.8. The pages found are the same, and no migration is needed.
