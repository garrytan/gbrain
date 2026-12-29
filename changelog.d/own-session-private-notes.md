**When you type in Claude Code or Codex, GBrain now shows the agent your private notes that fit; `gbrain config set context.private_notes off` switches that off.**

### Changed
- Session context includes your private notes and facts when the session is yours: a Claude Code or Codex session you type in, the local `gbrain context-pack` and `gbrain delta`, or a remote connection signed in as the brain's owner. Before, you had to pass `include_private: true` on every local call, and the hooks never had them.
- It also works when Claude Code or Codex reaches your own server over HTTP: with the owner's key, each prompt gets the notes that fit it. The prompt goes to that server only, and only after it said the key is the owner's.
- Other members, guest tokens, keys bound to nobody and OpenClaw, where other people can read along, get what they got before. When GBrain can't tell whose session it is, it leaves private notes out and says so in one line. That includes Codex's desktop, editor and phone apps and a tmux nobody is attached to.
- On a brain that has or had another member, bind your Claude Code or Codex connection to yourself once (`gbrain setup claude-code --stdio-member <you>`) to get them there.
- If you run a bot that types into its own terminal session of Claude Code or Codex, start it with `GBRAIN_SESSION_AGENT=<name>`. GBrain can't tell it from you otherwise.
- `include_private: false` leaves private notes out of one `context_pack` or `delta` call, for a remote owner too.

### Fixed
- With `decide.slots.recall_needed` on, a prompt hook adds no extra search results where `trust.read_policy filter` or a connection's `--min-trust` applies. That search didn't keep to them.

<!-- behavior-change: own_session_private_notes -->
