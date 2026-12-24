**On OpenClaw with a local brain, GBrain points Claude to your pages from a chat's first question on.**
<!-- behavior-change: openclaw_local_reader -->

### Fixed
- On OpenClaw with a local (PGLite) brain, a chat got no page pointers until its first GBrain tool call, because OpenClaw starts GBrain's server only then. The plugin now starts a small reader, `gbrain context-reader`, that answers until a server runs. It is on by default and there is no setting. Core Memory and checkpoints reach those first questions the same way. Nothing changes on Postgres.
- The reader gives the brain up as soon as another GBrain process wants it: a terminal command, a server, a backup, a restore, a move to Postgres. It only reads: it never creates, migrates or repairs a brain and starts no fact extraction, and group chats can't start it or read through it.

### What it costs
- The first question waits about 1.5 seconds longer. The reader uses about 250 MB of memory while it runs, and ends with OpenClaw or after ten minutes without a question.

### Known limits
- An older GBrain version on the same brain can't ask the reader to leave. It waits up to 30 seconds for the brain and then refuses, until the reader has had no question for ten minutes or OpenClaw is closed.
- A brain that no GBrain server has opened since it was created, replaced or upgraded gets no pointers until one has.
- Close OpenClaw before you replace a brain's folder by hand, as you would stop a server. The reader notices a replaced folder and leaves it alone, but not in the first moments of a copy over the same folder.
- If the reader needs more than 20 seconds to open a very large brain, a command that wants it in that time can be refused once. Run it again.
- If OpenClaw's GBrain server entry names another brain than the gateway itself uses, the reader stays off.
