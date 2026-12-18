**Importing a ChatGPT export keeps what was said in voice mode.**

### Fixed
- A ChatGPT export stores a turn spoken in voice mode as its transcript next to pointers to the audio, not as plain text. `gbrain transcripts ingest` kept only plain text, so every spoken turn was left out of the conversation page, and a conversation held entirely in voice mode was not imported at all. The transcript of a spoken turn is now imported in its place; images and audio files still are not. Re-importing the export rewrites the pages already imported.
