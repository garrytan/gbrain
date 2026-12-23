**`gbrain get` of a large page, `gbrain get --as-of` and `gbrain sync` of a folder or connector now work the same while `gbrain serve` is running (#13297).**

### Fixed
- `gbrain get <page>` over 1 MiB prints the whole page, checked against its size and SHA-256, while `gbrain serve` holds a PGLite brain. It used to refuse with `page_body_segmented`.
- `gbrain get --as-of` prints the same "nothing in force" answer and pages an edition over 1 MiB the same way with a server running as without one.
- `gbrain sync --source <id>` of a plain folder or a connector (Slack, Google, GitHub and the others) runs inside the server that holds the brain and prints the same output, `--json` document and exit code. The server keeps answering its agent meanwhile, Ctrl-C stops the sync, and the next run continues from what was saved.
- Such a sync uses the environment the server was started with. When it fails, the CLI says so, because an API key or token set only in your shell is not visible to the server.
- `gbrain sync --source <connector> --dry-run` on a managed brain says that connectors have no dry run and names the command to use. It used to end with an internal error.
- Stopping a connector sync with Ctrl-C no longer counts as a failure of the channel, meeting or feed it interrupted. Three such stops could put it on hold, so later syncs skipped it.
- A sync job's deadline now stops a plain-folder import partway and reports it as partial, so the next run continues.
