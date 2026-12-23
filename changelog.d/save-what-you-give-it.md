**GBrain saves what you give it and shows it as it was saved, so don't put passwords in it.**

<!-- behavior-change: save_as_given_by_default -->

### Changed
- **A password or key in a note or chat is now shown to every login that can read it.** Search, recall and the other read tools used to replace what looked like a credential; now they return the text as it was saved, and so do the models that read it. Page reads always did. Who can read a page or room hasn't changed.
- **To hide credentials, run `gbrain config set secrets.on_write redact`** on the machine that holds the brain. It hides them while saving and in search and recall results. The setting used to cover only pages that agents write over MCP. If you already set it to `redact` or `block`, chats, imports and results stay redacted, and Gmail follows it too unless `google.gmail.redact_credentials` is set.
- By default, nothing is scanned or redacted while saving either. Chats, the conversation archive, chat connectors, call imports, captured sessions, profile imports, storage cards and reasons for a change are saved as they were given. Until now most of these hid what looked like a credential, and the original was gone from the brain. Email addresses in chats and calls are no longer hidden either.
- Core memory and `gbrain compile-context` leave a page out only when it matches your own patterns or word list, unless the setting is on.
- Your own patterns in `~/.gbrain/harvest-private-patterns.txt` still apply, whatever the setting is.
- Nothing already saved changes. A page that hides a value keeps hiding it, also when the chat grows; only the messages added since are saved as they are. A message whose text was edited at its source is saved as it reads now, and a value from the secret store keeps its marker there. Upgrading rewrites no archived day.
- What was hidden while saving can't be restored from the brain: gbrain never kept those originals. Values that `gbrain repair secret-spans` or a publish replaced are in the secret store, and `gbrain secrets restore` still puts them back.
- The check before a Git push and the hiding of GBrain's own credentials in errors and logs work as before. Private keys stay out of the search index; a page read shows them.

### Fixed
- An ordinary link that happened to look like a Voyage key comes back whole from search (#13744). The check before a Git push still takes it for a key.
- With redaction on, a value after a password label is hidden only beside that label. One `POSTGRES_PASSWORD: postgres` line used to erase every "postgres" from the whole conversation (#13618). Words already erased can't be brought back.
- When an imported or archived chat grew, a marker that `gbrain repair secret-spans` had left in it lost its entry id, so `gbrain secrets restore` no longer found it. The marker now stays.
- `gbrain config get secrets.on_write` prints the setting instead of `***`, so you can check it. The same goes for `secrets.on_push`.
- If the config file exists but can't be read, credentials are hidden instead of assuming the setting is off.

Fixes #13618
