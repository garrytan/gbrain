**The documentation now says plainly that the database needs its own backup, also when all pages are in Git.**

### Changed
- The guide to Git-canonical sources said gbrain can rebuild the database from the commits. That is true only for pages that have a file. The guides now list what lives only in the database: facts taken from conversations, life events and concepts from the nightly run, private pages on a strict source, saved `think` answers, members and access tokens, and history. They also name the keys and logins in `~/.gbrain`, which neither Git nor a database backup holds. No behavior changed.
