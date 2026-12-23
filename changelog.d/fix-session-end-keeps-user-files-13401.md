---
important: data-loss
---
**Ending a Claude Code or Codex session no longer deletes files from a transcript folder you chose.**

### Fixed
- If `dream.synthesize.session_corpus_dir` in `config.json` names your own folder, the end of a session deleted old files at its top level and in its `sourced/` subfolder without a message or a copy. That hit `.txt` files after 90 days, or 30 days once a sweep had read them, and files with endings such as `.receipt.json`, `.source.json` and `.ledger.json`. gbrain now deletes nothing there because of its age. Contributed by @DaCal90 (#13401).
- With `facts.extraction_enabled` off, a sweep in v0.60.883.0 also deleted transcripts older than 90 days from that folder if it had begun to read them. It now deletes none there, and `gbrain doctor` no longer prints a command to delete them.
- When a session is resumed, gbrain writes its transcript again. If you had edited the earlier version in your own folder, your text now stays beside it in a file with `.replaced-` in its name.
- A sweep no longer writes over a file of yours that has the name of one of its own marks, such as `notes.txt.progress`. It leaves that transcript alone and reports `corpus_mark_not_ours`. The session hooks don't write over such a file either, for example `sourced/<session>.seat.json`.
- `gbrain doctor` no longer says that unread files in your folder will be deleted.

**If you set this key to a folder of your own,** check it for missing older files and restore them from a backup. gbrain kept no copy. Brains where the key was only set with `gbrain config set`, or not set, were not affected.

**The transcripts gbrain saves in your folder now stay too,** because nothing proves for certain which files gbrain wrote. Delete them yourself when you no longer want them. In gbrain's default folder, `~/.gbrain/transcripts/corpus`, old transcripts are still deleted as before.
