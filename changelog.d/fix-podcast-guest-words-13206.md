**Published-works pages say who is speaking, and keep every word of a post.**

### Fixed
- A WebVTT transcript that names its speakers is saved as one `Name: words` paragraph per turn, whether the feed links it or you attach it. The names used to be dropped, so a guest's words read as yours on your page. In such a file, words with no name are saved under "Unknown speaker" (#13206).
- Transcripts a feed links in the podcast JSON format are saved the same way instead of as raw JSON, and SubRip files served as `application/x-subrip` are no longer skipped. When a feed offers several formats, the first that can name speakers is used, and one other if it cannot be read, a SubRip or plain-text one first. Automatic captions are read once instead of two or three times.
- A `<` that a post shows as text (`< 10 ms`, `Map<string, User>`) no longer deletes everything up to the next `>`, and Atom posts written as XHTML keep their text.
- Posts still in a feed get their missing words back on the next sync. Transcripts already saved change only when you ask: run `gbrain sync --source <id> --full` to read them again, and attach a local transcript file again. `gbrain works list --source <id> --json` shows which works have a transcript.

<!-- behavior-change: published_works_speakers_13206 -->
