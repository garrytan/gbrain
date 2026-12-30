**A provider key you type into GBrain's Credentials page is now the key GBrain uses, even when the server has one of its own.**

Until now a key from the server's environment or `config.json` always won, so a key typed by the owner was saved and then ignored.

### Added
- **Your typed key goes first.** Save an OpenAI, Anthropic, Gemini or Voyage key on the Credentials page while the server has its own, and GBrain asks the provider about it, then uses it from the next call. Background jobs and a worker that is already running use it too, with no restart.
- **A bad key can't take over.** If the provider refuses the key, can't be reached or doesn't clearly accept it, nothing is saved and the key in use stays.
- **The way back is one step.** Remove the key, switch it off or let it expire, and GBrain uses the server's own key again from the next call. The page shows which key yours replaces.
- **For apps on the connections API:** `POST /admin/api/v1/connections/<provider>:default/secret` takes `use_first: true`. Each provider row has `saved_key_can_go_first`, `saved_key_first`, `fallback_key` and `fallback_env_var_name`, and a new answer, `KEY_NOT_CONFIRMED`, says that the provider gave neither a yes nor a no.

Nothing changes for keys you saved earlier, keys saved with `gbrain creds set` or imported keys. Type one again to make it go first.

<!-- behavior-change: typed_key_goes_first -->
