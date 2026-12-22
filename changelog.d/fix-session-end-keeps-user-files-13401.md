---
important: data-loss
---
**Ending a Claude Code or Codex session no longer deletes your own files from a transcript folder you chose.**

### Fixed
- If `dream.synthesize.session_corpus_dir` in `config.json` names your own folder, the end of a session deleted old files at its top level without a message or a copy: `.txt` files after 90 days, or 30 days once a sweep had read them, and files with endings such as `.receipt.json`, `.source.json` and `.ledger.json`. gbrain now deletes only files there that it can prove it wrote. In doubt the file stays. Contributed by @DaCal90 (#13401).
- `gbrain doctor` no longer says that your own unread files in that folder will be deleted.

**If you set this key to a folder of your own,** check it for missing older files and restore them from a backup. gbrain kept no copy. Brains where the key was only set with `gbrain config set`, or not set, were not affected.

Session files that gbrain captured into that folder before it used a `sourced/` subfolder have only a session id as their name, so they now stay too. Delete them yourself if you don't want them.
