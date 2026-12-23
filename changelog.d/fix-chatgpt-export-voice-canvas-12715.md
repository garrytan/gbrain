---
bump: patch
---

**What you said to ChatGPT in voice mode, and the documents it wrote in canvas, are no longer missing from imported chats.**

### Fixed
- `gbrain transcripts ingest` of a ChatGPT export keeps spoken turns, yours and ChatGPT's, in their place beside typed ones. A conversation held only by voice is imported too (#12715).
- A canvas document appears once in the chat, readable and under its name, and so does a rewrite of the whole document. Exports from 2024 no longer put the tool call on the page as raw JSON. Edits to a part of a document, comments and calls that can't be read are left out (#12767).
- `gbrain connectors sync chatgpt` reads both as well.
- To complete chats you imported before, import the same export file again, without `--since`. Pages are updated in place. For chats that came through the live sync, `gbrain connectors sync chatgpt --full` does it; it downloads your whole history again, so run it only if you need the older chats.
- **Before you import again,** copy out notes and dated entries you added to a chat page yourself. An import writes the page anew from the chat and removes them, as it did before this release (#13821). They stay in the page's history (`gbrain history <slug> --include-body --json`).
