**Three skills now ask you before they upload audio, import your chats in bulk or put a webhook live.**

### Fixed
- `voice-note-ingest` transcribes on your machine by default. It asks before raw audio goes to a paid service, shows one preview before it files anything, and keeps the audio only if you say yes to that. Its instructions used to recommend a cloud transcriber and upload the audio as the first step.
- `conversation-archive` shows one plan before a bulk import: who can read the brain, what goes where, the redactions, and any paid background work. After your yes it imports one conversation, checks that nothing unapproved is queued, then imports the rest. The automatic conversation archive works as before and doesn't ask.
- `webhook-transforms` builds and tests on your machine first. It waits for your yes before it starts a listener, registers a webhook, connects a sender, sends a test POST or writes to the brain.
- One yes covers the plan you were shown. These rules were already in each skill's longer `hardening.md`; now they are also in the short `SKILL.md` agents read first.
