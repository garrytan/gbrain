**On a default install, your agent can now say where a fact came from when it saves one.**

<!-- behavior-change: default_list_shows_content_origin -->

### Fixed
- The tool lists that `gbrain setup claude-code` and `gbrain setup codex` register, and the one gbrain prints for opencode, now show `content_origin` on `remember`, for one fact and for each entry in `items`. The server already accepted the field, but these short lists left it out, so an agent had no way to know that text you pasted should be saved as `tool_output` and your own words as `user_said`. Each list grows by 96 tokens.
