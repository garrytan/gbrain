**GBrain saves what you give it, so don't put passwords in it.**

<!-- behavior-change: save_as_given_by_default -->

### Changed
- By default, nothing is scanned or redacted while saving. Chats, the conversation archive, chat connectors, call imports, captured sessions, profile imports, storage cards and reasons for a change are saved as they were given. Until now most of these hid what looked like a credential, and the original was gone from the brain. Email addresses in chats and calls are no longer hidden either.
- **What that means:** a password in a new chat is readable by everyone who can already read that chat's page, and by the models that read it. Who can read a page hasn't changed.
- **To hide credentials while saving, as before,** run `gbrain config set secrets.on_write redact` on the machine that holds the brain. The setting used to cover only pages that agents write over MCP, and now covers every way of saving. If you already set it to `redact` or `block`, chats and imports stay redacted, and Gmail follows it too unless `google.gmail.redact_credentials` is set.
- Your own patterns in `~/.gbrain/harvest-private-patterns.txt` still apply, whatever the setting is.
- Nothing already saved changes. A page that hides a value keeps hiding it, also when the chat grows; only the messages added since are saved as they are. Upgrading rewrites no archived day.
- The check before a Git push, the redaction of search and recall results, and the hiding of GBrain's own credentials in output and logs work as before.

### Fixed
- With redaction on, a value after a password label is hidden only beside that label. One `POSTGRES_PASSWORD: postgres` line used to erase every "postgres" from the whole conversation (#13618). Words already erased can't be brought back.
- `gbrain config get secrets.on_write` prints the setting instead of `***`, so you can check it. The same goes for `secrets.on_push`.
- If the config file exists but can't be read, saving hides credentials instead of assuming the setting is off.

Fixes #13618
