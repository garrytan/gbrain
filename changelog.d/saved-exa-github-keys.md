**GBrain now uses the Exa and GitHub keys you save.** They were stored on the Connections page or with `gbrain creds set` and never used.

### Added
- `gbrain dedupe --exa` works with a saved Exa key, within the same caps. Stopping the key during a run stops the searches.
- A GitHub source can read with your saved GitHub key. `gbrain creds use github on --source <id>` shows the repositories it would read and asks you first. The Connections API has the same step.
- `gbrain doctor` and the Connections API list both keys, and which GitHub sources read with yours.

### Changed
- No existing GitHub source starts reading more. A source that had no token still reads nothing until you allow it, and a private repository you weren't shown is never read with the saved key.
- An Exa or GitHub key saved before this release stays off until you switch it on. `EXA_API_KEY`, `GH_TOKEN`, a GitHub App and a source's own `--token-env` still win.
- The Connections API no longer treats `GITHUB_TOKEN` as the GitHub key in use. GitHub sources never read it by default.

<!-- behavior-change: saved_exa_github_keys_used_13461 -->
