**GBrain now uses the OpenAI, Anthropic, Gemini and Voyage keys you save.** A key saved on the Connections page or with `gbrain creds set` was stored and never used, so calls failed as if you had no key.

### Added
- Saved keys work for search, chat and background jobs. Saving, replacing or removing one applies to a running server at once.
- `gbrain creds use <provider> on|off` starts or stops GBrain's use of a saved key and keeps the key. The Connections API has the same switch.
- The Connections API lists each provider with the key in use, the jobs that may call it, and the spending limits that apply.

### Changed
- Keys saved before this release stay off until you switch them on, because background jobs can spend money with them. `gbrain doctor` lists them.
- Environment variables and `config.json` still win over a saved key, and saving a key now tells you when one does.
- On a shared brain, other users' searches and saves can spend with your saved key, as they already could with a key from an environment variable. They can't see or change the key.
- A key you switched off stays off when you replace it, on the page and with `gbrain creds set --replace`.
- After you remove or switch off a saved key, or it expires, GBrain stops calling that provider. It doesn't move the work to another provider, even with `chat_fallback_chain` set.
- A saved Voyage key isn't sent to an address from the brain's own settings. Put the address in `config.json` instead.
- The Connections API no longer returns the last four characters of a key. Its test button always tests the saved key.
- Audio transcription also accepts an OpenAI key from `config.json`.
- Saved Exa and GitHub keys are stored but not used yet.

### Fixed
- Saving a key is refused when Git would commit the file it is stored in, or can't say. Before, a first save in a new folder wrote no `.gitignore`.
- Failed audio transcriptions, reranks and retried calls no longer repeat a key in their error text.
- The Connections API refuses an expiry date it can't read. Before, it saved the key without one.
- The Connections page no longer treats `GOOGLE_API_KEY` as the Gemini key in use. GBrain never read it.

<!-- behavior-change: saved_provider_keys_used_13461 -->
