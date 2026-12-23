**GBrain has one privacy mark, and you and your agent decide when to use it.**

Mark a page or a fact private, and only the owner can get it through GBrain. Anyone the owner has added can read the rest. GBrain never guesses what is private, though some imports arrive marked, such as iMessage and private Slack channels.

### What you'll notice
- When your agent reads something private, the result ends with a notice that names it, in MCP and on the command line. Your agent can then decide whether what it writes next should be private too, and what to share when someone else asks.
- Your agent gets one short text on how to use the mark, in the instructions `gbrain setup` writes and in the MCP instructions.
- `remember` now shows its `visibility` setting to agents on the everyday tool list.
- The mark covers the page itself. What was made from it before you marked it, or copied to another page, stays readable; your agent can mark or delete it.
- What we do, what arrives marked, what we don't do, and why: `docs/guides/privacy.md`.

To add the text to instructions an earlier version wrote, run `gbrain setup claude-code --instructions-only` (or `codex`).

<!-- behavior-change: one_private_mark -->
<!-- readme-edit: the README gets a short section on the one privacy mark, linking to docs/guides/privacy.md -->
