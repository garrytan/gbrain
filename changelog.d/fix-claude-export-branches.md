**Importing a Claude.ai export keeps only the current version of each conversation, not the questions you edited or the answers you regenerated.**

### Fixed
- A Claude.ai export lists every message of a conversation, and each one names the message before it: an edited question or a regenerated answer sits beside the turn it replaced, and the export keeps both. `gbrain transcripts ingest` read the list in order, so the page held the replaced turns too, as if both versions had been said. When the messages name their parents, the import now keeps the newest branch (the newest message and the ones before it), as it already did for ChatGPT exports. Re-importing the export rewrites the pages already imported.
