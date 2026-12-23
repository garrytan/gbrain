<!-- behavior-change: starter_remember_user_said -->
**On a default Claude Code or Codex setup, your agent can now save a fact as something you said.**

`gbrain setup claude-code` and `gbrain setup codex` show the agent `remember` with a `content_origin` to set, `user_said` among its values. The connection then refused exactly that value and saved nothing, so the agent had to save the fact again without saying where it came from.

### Fixed
- The `starter` tool surface accepts `content_origin: "user_said"` on `remember`, for one fact and for each entry in `items`. It changes how the fact is labeled, not how far it is trusted: the trust tier stays `agent_written`. `inferred` and `tool_output` work as before.
