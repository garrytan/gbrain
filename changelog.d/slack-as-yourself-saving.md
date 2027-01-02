**Slack as yourself: your direct messages, group messages, channels and threads, from several workspaces, readable only by you.**

Until now GBrain read Slack as a bot, and only channels the bot was invited to. Now you can connect with your own token. `gbrain sources add <id> --kind slack --account <name>` checks it at Slack and makes the source; `gbrain sync` and autopilot do the rest.

- **One page for each conversation and day,** with threads and who wrote what. What you add to a page stays there.
- **Read only, and yours alone,** from the first page. A source that is shared with others stops reading.
- **You choose:** which kinds of conversation, which ones to leave out, and from when (`--start now`, a day, or everything Slack still has).
- **New messages first, then history,** and a sync that is interrupted goes on where it was.
- Edits and deletions are followed. Pages stay when Slack only stops showing old messages.

For the Slack bot, a sync that was cut off in the middle of a day no longer loses facts read from that day (reported by @DaCal90).

`--kind slack` with `--channels` stays the bot. Works on PGLite and Postgres; the Rust engine follows in its own change. Guide: [docs/guides/slack-as-yourself.md](docs/guides/slack-as-yourself.md).
