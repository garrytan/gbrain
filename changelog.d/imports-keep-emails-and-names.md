**Imported conversations and calls keep email addresses and names as you said them.**

<!-- behavior-change: imports_keep_emails_and_names -->

### Fixed
- `gbrain transcripts ingest`, `gbrain import --calls` and the conversation archive replaced every email address, and the name of one particular agent, with `<REDACTED:user-pattern>`. That list is meant for skills you publish. Imports now keep those words. Passwords and keys are still replaced, and so is everything your own `~/.gbrain/harvest-private-patterns.txt` names. If you want email addresses masked, add a pattern for them there.
- Pages you already have get the words back from the original, if you still have it. Nothing is re-read just because you upgraded:
  - `gbrain transcripts ingest <export>`: run it again on the same export.
  - Conversation archive: `gbrain transcripts archive backfill --from YYYY-MM-DD`.
  - Calls: a file is imported once, so delete its page (`gbrain delete <slug>`) and import the folder again. What you added to that page stays only in its saved versions.
- Notes you added to a conversation page stay, and words your own patterns masked stay masked. Without the original, the masked words can't be brought back.
