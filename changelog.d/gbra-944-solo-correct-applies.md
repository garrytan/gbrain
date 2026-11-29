**On a one-user brain, a correction your local agent saves now fixes the wrong fact at once, and the Claude Code plugin installs from the slim plugin branch.**

<!-- behavior-change: correct_solo_stdio_applies_gst4067 -->

### Changed
- `correct` from an MCP server your agent runs locally over stdio, on a brain with no owner set, no access members and `access.serves` not `several`, now replaces or withdraws the wrong fact and makes the rule active for search in the same call, like `gbrain correct` run by your own agent. Recall returns the corrected fact right away; before, the correction stayed proposed and the wrong fact stayed live until `gbrain rules approve`. The rule still reaches the standing-rules section only after you approve that revision. Tokens that act for no member, brains with members or serving several people, and calls for an audience, through a subagent or under a slug fence still propose and leave the fact unchanged.
- A `me` rule saved this way stays private; its activation is written by the brain host only after checking that the rule page is still the proposal this correction wrote, at the revision it wrote, and that the brain still has one user.

### Documentation
- The Claude Code plugin install now reads `/plugin marketplace add garrytan/gbrain@codex-plugin` (README, INSTALL_FOR_AGENTS.md, docs/mcp/CLAUDE_CODE.md): the slim plugin tree each release publishes, without the development repo. Needs Claude Code 2.1.71 or newer.
- docs/guides/standing-rules.md says when a brain has one user and what a local stdio agent's correction does there.
