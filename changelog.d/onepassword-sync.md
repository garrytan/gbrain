**Save an API key in a 1Password vault, and GBrain uses it and follows every change.**

### Added
- **Keys from 1Password.** Connect one vault with a 1Password service account (`gbrain creds 1password connect --stdin`), tag an item `gbrain/openai` (or `anthropic`, `gemini`, `voyage`, `exa`, `github`, or a name of your own), and run `gbrain creds 1password sync` once. From then on GBrain looks every hour by itself. A changed key is tried at its provider first, and a refused one leaves the old key in use. A deleted or untagged one goes out of use and can be brought back for 30 days. Keys you set by hand are never touched, and when 1Password can't be reached nothing changes. Cards, logins, 1Password's own tokens and the recovery key or a backup of GBrain's encrypted credentials never come in, and an item without a tag is never opened. GBrain only reads the vault, unless you pick keys that should go there too. Works with every engine, the Rust engine included.
- `gbrain creds 1password preview` shows what a sync would do without reading a secret, and `status` shows what was skipped and why, such as a mistyped tag. `gbrain doctor` has the check `onepassword_sync`.
- The dashboard's API has the same calls for the signed-in owner, under `/admin/api/v1/onepassword`.
- The token and the keys are saved as readable text until you set up encryption with `gbrain custody`. GBrain says so before you enter the token.
- Guide: [docs/guides/onepassword-sync.md](docs/guides/onepassword-sync.md).
