**Taking back a conversation extraction no longer brings back what you forgot or corrected after it.**

### Fixed
- `gbrain repair conversation-run` gave an older fact back although its sentence was forgotten or corrected after the run, when the older fact had another subject or private mark. It now stays gone, and the preview names each one. The same holds for `--undo`.
- An older fact that was open to your other agents, and that a run made private, is open again after the run is taken back, unless something else keeps it private. This works for runs made with this version or later.
