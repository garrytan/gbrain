**GBrain can read Slack as you: the part that fetches and makes the pages is there, and saving them comes next.**

### Added
- Reading Slack with your own sign-in instead of a bot: your direct messages, group messages, private and public channels with their threads, one private page per conversation and day. Edits, deletions and late replies arrive, pages stay when Slack hides or deletes old messages, a long history goes on where it stopped, and a source can also start at a given moment without loading history. You can't turn this on yet: it is connected once its pages can be saved on PGLite, Postgres and the Rust engine alike. Thanks to @DaCal90, whose five reports on the draft found gaps in it.

### Changed
- Slack day pages name a file with its link on Slack.
- The list of a large Slack workspace's people is read at the pace Slack allows for it.
