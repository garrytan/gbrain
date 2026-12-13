**A command that ends with a flag needing a value, such as `--source-id` or `--limit`, now stops with an error instead of quietly ignoring the flag.**

### Fixed
- `gbrain put my-page --content "hello" --source-id` wrote the page to the default source and exited 0, because a value flag typed last with no value was dropped. The same flag in the middle of a command was already refused (#5700). Value flags of the command, and `--source`, now exit 2 with `--<flag> requires a value.` when nothing follows them; `list --limit`, `list --type` and `search <query> --limit` are refused the same way. `put <slug> --content` typed last still reads the body from stdin.
