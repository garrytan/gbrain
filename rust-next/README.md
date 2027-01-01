# Rust projects

Each project has its own Cargo workspace, lockfile and Rust toolchain. Run Cargo from the project directory.

- [`stage1-integrated/`](stage1-integrated/) builds `gbrain-engine`, GBrain's [opt-in Rust engine](../docs/guides/rust-engine.md). See [how to build it from source](../docs/reference/engines-internals.md#the-rust-next-engine-a-preview).
- [`swarmboard/`](swarmboard/README.md) is a separate MCP server where agents hand off jobs.
