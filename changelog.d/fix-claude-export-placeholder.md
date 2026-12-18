**Importing a Claude.ai export no longer fills conversation pages with "This block is not supported on your current device yet."**

### Fixed
- In a Claude.ai export, each message's plain `text` shows every web search, tool call, tool result and thinking block as the sentence "This block is not supported on your current device yet.", usually in a code block. `gbrain transcripts ingest` imported that sentence as part of the message, so it landed on the page wherever Claude searched the web, ran a tool or thought. The import now leaves the sentence out and keeps the rest of the text as written; a message that held nothing else is skipped like any empty one. Re-importing the export rewrites the pages already imported.
