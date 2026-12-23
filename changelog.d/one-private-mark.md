**GBrain has one privacy mark, and you and your agent decide when to use it.**

Mark a page or a fact private, and only the owner can get it through GBrain. Anyone the owner has added can read the rest. GBrain never guesses what is private.

### What you'll notice
- When your agent reads something private, the result ends with a notice that names it, in MCP and on the command line. Your agent can then decide whether what it writes next should be private too, and what to share when someone else asks.
- Your agent gets one short text on how to use the mark: in the instructions `gbrain setup` writes, in the MCP instructions, and in the tools that save pages and facts.
- `remember` now shows its `visibility` setting to agents on the everyday tool list.
- Not finished yet: a dated line or a fact copied from a private page onto another page stays readable there.
- What we do, what we don't, and why: `docs/guides/privacy.md`.

To add the text to instructions an earlier version wrote, run `gbrain setup claude-code --instructions-only` (or `codex`).

<!-- behavior-change: one_private_mark -->
