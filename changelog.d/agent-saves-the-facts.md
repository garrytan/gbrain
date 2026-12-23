**Your agent now saves what matters without being asked. GBrain no longer needs you to say "remember this".**

### Added
- Claude Code, Codex, OpenClaw, Hermes and agents connected over MCP get one short instruction, on by default: when to save, what is worth saving, whose page it goes on, and how to correct an old fact instead of adding a second one. When a name fits two people, the agent leaves the fact on the page it came from and asks you. When an email contradicts you, it keeps both and says so. It is the same text everywhere ([`skills/conventions/saving-facts.md`](skills/conventions/saving-facts.md)).
- `gbrain upgrade` updates the instruction text GBrain installed earlier. Your own text around it stays, and a block you deleted or declined doesn't come back.

### Changed
- GBrain works out no facts by itself here: your agent does, and hands them over with `remember`. Without an agent running, no new facts get picked out this way. Conversations and saved facts stay.
- `gbrain init` and `gbrain upgrade` no longer ask whether agents may save. To turn it off, say "stop saving things on your own", or run `gbrain config set memory.agent_writeback off`. An `off` you set before stays off.
- This also applies to shared brains, where everyone you added can read what an agent saves.

<!-- behavior-change: agent_saves_facts -->
