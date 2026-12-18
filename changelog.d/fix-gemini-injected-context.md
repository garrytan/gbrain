**Imported Gemini CLI sessions no longer start with the CLI's environment preamble as if you had written it.**

### Fixed
- Gemini CLI opens every session with a message of its own under the user role, `<session_context>`: the date, your operating system, the workspace folders, the directory tree and project memory. A hook's added context is stored the same way, inside `<hook_context>`. Gemini CLI leaves these out when it rebuilds a session's history, but `gbrain transcripts ingest` and the conversation archive imported them as your words, on a session marked as yours. They are now removed, and what you typed in the same message is kept. Re-importing a session rewrites its page; an archived day that held the preamble is rewritten without it on the next pass that reads it.
