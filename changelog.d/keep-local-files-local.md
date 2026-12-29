---
important: security
---
**Folders, repositories and keys you keep on your own machine stay there.**

<!-- behavior-change: unhardened_repository_is_not_pushed -->
<!-- behavior-change: database_only_folder_every_spelling -->

### Fixed
- A `storage.db_only` folder stays out of Git however its name is spelled on disk, also in the first commit GBrain makes.
- A note you make private just before its folder leaves Git is private in the brain too.
- The check that keeps imported chats out of a public repository reads the commits Git would really send, and pushes only the commit it checked.
- A repository you took back with `gbrain sources unharden` is no longer pushed when another brain sets its hook up again.
- People who watch a relay session no longer see a saved key that contains a quote or a backslash.
- Grading a take from a page marked `embed_skip` looks for evidence by its words, and sends nothing to the embedding provider.

### Changed
- Turning automatic saving off, or on again, now says that an open session is saved when it is closed or compacted, so what was said in between is read if saving is on by then.
- The guide says that text from images isn't checked like other imported text, and that image import is off by default.

Contributed by @DaCal90.
