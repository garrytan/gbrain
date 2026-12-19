**A Gemini CLI session resumed from an older `.json` save is imported whole, instead of losing the turns after the resume.**

### Fixed
- Gemini CLI continues a session saved in its older single-JSON format in a `.jsonl` file of the same name, after copying the old record into it, and leaves the `.json` as it was. `gbrain transcripts ingest` read both files as the same session, so they wrote one page on every run, and when the `.json` was read last the page kept only the turns before the resume. A `.json` with a `.jsonl` of the same name beside it is now left out: the `.jsonl` holds all it had, and the turns since.
