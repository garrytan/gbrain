**The workflow of the opt-in Rust engine also runs the tests that save through `gbrain` with the built program.**

### Tests

- `test/rust-next-save-engine.test.ts` saves, edits, deletes and restores pages, and remembers and forgets facts, over the command line and MCP with the real engine. `Rust Next Engine` runs it on every change to the engine and fails if it runs no test.

### Docs

- [Saving on the rust-next engine](docs/reference/engines-internals.md) says that a saved page is found by its words at once, and that these commands make no embeddings yet.
