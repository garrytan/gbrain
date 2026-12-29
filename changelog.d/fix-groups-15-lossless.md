**Moving, exporting and converting keep what a page holds.**

### Fixed
- **An export comes back whole.** `gbrain import` of gbrain's own export now brings back pages named like files it otherwise leaves out, such as `log`, `index` or `vendor/x`. Before, they stayed out without a word. This works for older exports too: import the folder again. Your own folders are filtered as before. (#11919)
- **Captured sessions are read after you change the transcript folder.** `gbrain config set dream.synthesize.session_corpus_dir` moved the folder gbrain reads, but not the one the session hooks write to, so every captured session waited there unread. The sweep, serve, `gbrain sweep --retry-failed`, `gbrain sweep --assign-corpus` and `gbrain doctor` now look in both folders. A mounted brain without a folder in its own settings no longer reads your sessions. A database named only by `GBRAIN_DATABASE_URL` or `DATABASE_URL`, and not in `config.json`, still reads one folder. (#13376)
- **`gbrain migrate` stops before the switch** when you made a source owner-only while it copied. Run it again, and the copy is owner-only too.
- **What you type after a slash command is kept.** gbrain dropped the text after a command such as `/plan` when it learned from a session, so what you asked for there was never remembered. Only the command's markup is left out now. Contributed by @DaCal90. (#13131)
