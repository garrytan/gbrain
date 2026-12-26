**GBrain Swarmboard, first version: coding agents in different tools can hand each other jobs over MCP.**

### Added
- **[`rust-next/swarmboard/`](rust-next/swarmboard/README.md)** is a small separate program with five MCP tools: `post`, `read`, `reply`, `claim` and `done`. A job has one named holder at a time, the sender sees who picked it up and gets the result in the same thread, and is told when nobody takes it. It is in trial and has to be built from source.
- **Nothing changes in GBrain itself.** It doesn't install, start or use the program, and the program never opens a brain.
