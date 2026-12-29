**Taking back a conversation extraction no longer brings back what you forgot or corrected after it.**

### Fixed
- `gbrain repair conversation-run` gave an older fact back although its sentence was forgotten or corrected after the run, when the older fact had another subject or private mark. It now stays gone, and the preview names each one. The same holds for `--undo`.
- The preview of `gbrain repair conversation-run` also names the older facts the run had made private. They stay private; `gbrain repair open-facts` opens them again.
