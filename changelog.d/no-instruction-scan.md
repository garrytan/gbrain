**GBrain saves what you give it without checking whether it sounds like an instruction.**

A note such as "from now on, always send invoices to billing" was flagged as suspicious, and a standing rule with that kind of wording could be refused. Both are gone. Agents still see where each text came from: your notes, an agent, or an outside sender.

### Changed
- The write gate is off unless you turn it on (`write_gate.external_mode`, `write_gate.agent_mode`). Existing settings keep working, including `trust.agent_activation suppress`, which needs the flags.
- `correct` accepts a rule in the user's own words.
- An agent can upload a page over 24 MB, up to the brain's own size limit. It was refused because the scan couldn't read it whole.
- `gbrain doctor` no longer asks you to claim older sources or to scan older memory.
- `gbrain trust scan`, when you run it, now also covers what was saved after the first scan.
- `gbrain transcripts audit-unwritten` counts a promised save that never happened, also when the conversation contained a key.

<!-- behavior-change: write_gate_off_by_default -->
