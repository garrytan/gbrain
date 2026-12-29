**An agent that asks a large brain on the opt-in Rust engine too early is told to ask again, and not that the engine is broken.**

### Fixed
- When the engine needs long to get a brain ready, for example while it makes its database again from Git, a command now stops waiting after 50 seconds and says `rust_engine_starting`, which can be repeated. Before, it waited two minutes, longer than many MCP clients do, and then said that the engine didn't start and that its program should be checked. The engine goes on by itself in both cases. `gbrain serve` no longer keeps its client waiting for the engine: it lists its tools after 3 seconds at the latest, and a tool that is called too early waits up to 50 seconds and then says the same. Reported by @DaCal90.
