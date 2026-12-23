---
bump: patch
---

**Importing a Claude or ChatGPT account export now keeps library excerpts out of memory in more forms of the file.**

### Fixed
- `gbrain transcripts ingest` handles more forms of a Claude or ChatGPT account export when a conversation used a reference library.
- A conversation whose export doesn't show clearly what a gbrain tool returned is not saved on a brain that has had a library attached, or when the conversation itself shows library text. The import names it, and with `--quiet` it says how many there were. On other brains such a conversation is saved as before.
