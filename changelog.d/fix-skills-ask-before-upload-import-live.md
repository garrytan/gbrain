**Skills no longer hold your own text back from the models you set up, and they ask before audio, shared imports and webhooks.**

### Changed
- `two-tier-extraction` sends personal mail and medical, legal or tax text to the models you set up. It used to keep them local or send them to a review queue unless you opted in. It also stops setting aside mail that looks like it holds a password or key. People or folders you name are still left out.
- `voice-note-ingest`, `meeting-ingestion`, `conversation-archive`, `cold-start` and `bulk-ingestion` save your text as it was said. They used to mask passwords, ID numbers, phone numbers and addresses first. To hide credentials while saving, run `gbrain config set secrets.on_write redact`.
- `academic-verify`, `fact-check` and `perplexity-research` no longer strip private names or ask again before your text goes to your embedding model or to Perplexity. They still ask before a paid call.
- A keyword search that can't apply an exclusion now tells the agent to rerun it as a normal search right away. It used to ask you first, because the query goes to your embedding provider.
- `gbrain doctor --probe` needs one approval, for its cost. If you already approved spending (`spend.posture` or a per-run limit), it runs without asking. The same goes for the fixes `gbrain doctor` suggests that call your own model, such as embedding large pages.

### Fixed
- `voice-note-ingest` uses the transcriber you set up. It asks before raw audio goes to one you haven't.
- `conversation-archive` previews a bulk import and asks when other people can read the brain, or when it can't tell. On a brain only you read, your request is the yes. It no longer treats `shared: false` in `gbrain whoami` as proof that only you can read it.
- `webhook-transforms` builds and tests on your machine first. It waits for your yes before it starts a listener, registers a webhook, connects a sender, sends a test POST or writes to the brain.
