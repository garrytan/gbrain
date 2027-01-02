**Collectors can save on PGLite and Postgres: a program that reads a service hands over its pages and its position, and gbrain does the rest.**

A collector lists what is new at a service and makes pages. It knows no database. `src/core/connectors/saving.ts` is all it sees.

- **One run per account.** A second run on the same account, in any process, says it is busy and reads nothing. A run that lost its lock writes nothing more.
- **Nothing is doubled or skipped after a break.** The next run starts from the position kept last. On a brain with the write journal a position counts only once the pages before it are in.
- **One bad item doesn't stop the rest.** It is set aside and tried again later.
- **Nothing is deleted because it is missing from a list.** A page goes only when the service says that its item is gone. A page you wrote yourself is never written on or deleted, and one you removed for good stays away.
- `gbrain sync --source <id>` and autopilot run such a source. Settings of the source, and who may read it, stay as you set them.

No collector uses it yet; the first ones follow. The Rust engine follows in its own change.
