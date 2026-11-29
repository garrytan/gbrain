**A managed brain on the Rust engine now syncs GitHub connector sources; other connector kinds refuse before they fetch anything.**

### Fixed
- On a Rust brain in managed mode, `gbrain sync` of a GitHub connector source now imports, updates and checks issues the same way it does on PGLite, on one host and on a multi-user store. Before, it stopped at its first read with `engine_capability_missing`.
- A retried connector approval whose transaction runs again on a Rust brain now admits nothing the second time, as on PGLite.
- On a Rust brain in managed mode, `gbrain sync` of a Google, meetings, Slack, iMessage or Apple Contacts connector source now refuses with `engine_capability_missing` before it asks the provider for anything, and writes nothing. Before, Google, meetings and Slack syncs called their provider first and only then failed. `gbrain engine swap --to rust --plan` names these kinds as the one known loss of a managed brain. PGLite and Postgres brains run every kind.
