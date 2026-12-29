**Your own Claude Code and Codex sessions, and the local `gbrain context-pack` and `gbrain delta`, now include your private notes and facts; `gbrain config set context.private_notes off` switches that off.**

### Changed
- Session context includes your private notes and facts when the session is yours: a Claude Code or Codex session you type in, a local command, or a remote connection signed in as the brain's owner. Before, you had to pass `include_private: true` on every local call, and the hooks never had them.
- Nothing changes for other members, guest tokens, HTTP and read-only servers or OpenClaw, where other people can read along. When GBrain can't tell whose session it is, private notes stay out.
- On a brain that has or had another member, bind your Claude Code or Codex connection to yourself once (`gbrain setup claude-code --stdio-member <you>`) to get them there.
- If you run a bot that types into its own terminal session of Claude Code or Codex, start it with `GBRAIN_SESSION_AGENT=<name>`. GBrain can't tell it from you otherwise.
- `include_private: false` leaves private notes out of one `context_pack` or `delta` call, for a remote owner too.

<!-- behavior-change: own_session_private_notes -->
