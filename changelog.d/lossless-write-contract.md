**One set of storage tests now runs every night on PGLite, PostgreSQL and the Rust engine, and shows where an engine loses or changes what you saved.**

### For contributors
- `test/storage-contract/` holds nine scenarios for lossless saves, stable page names and lasting corrections and deletions. Each has one correct outcome for every engine and uses only the command line, MCP and the page files. Broken steps are listed with their open issue and never count as a pass; the Rust engine is reported as `unsupported` until it can save and import. See `docs/architecture/storage-contract.md`.
- `storage-contract-nightly.yml` also plants faults in front of each engine and fails when a scenario misses one. The core scenarios run on PGLite in the full test suite.
